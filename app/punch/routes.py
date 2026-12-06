import os
import time
from datetime import datetime
from pathlib import Path

from flask import current_app, jsonify, make_response, render_template, request, send_file

from app.liveness import consume_challenge, issue_challenge
from app.models import Company, Ponto, Worksite, db
from app.observability import increment_metric
from app.passive_liveness import analyze_passive_face_liveness
from app.punch import bp
from app.punch.assistant import is_punch_live_assistant_enabled
from app.punch.rules import check_duplicate_punch
from app.punch.service import recognize_encoding, recognize_registered_user

ALLOWED_TYPES = {"ENTRADA", "SAIDA"}
ERROR_MESSAGES = {
    "invalid_frame": "Quadro inválido ou não processável.",
    "invalid_frame_count": "A sequência da câmera está incompleta. Tente novamente.",
    "no_face": "Nenhum rosto foi detectado.",
    "multiple_faces": "Mantenha apenas uma pessoa diante da câmera.",
    "landmarks_unavailable": "Não foi possível validar os movimentos do rosto.",
    "liveness_failed": "Não foi possível confirmar uma captura ao vivo. Mantenha o rosto centralizado por alguns segundos.",
    "insufficient_quality_frames": "Não houve leituras faciais nítidas suficientes. Melhore a iluminação e mantenha o rosto estável.",
    "inconsistent_face": "As leituras não representam um único rosto consistente. Reinicie a captura.",
    "too_dark": "Ambiente muito escuro. Procure um local mais iluminado.",
    "too_bright": "Luz muito forte ou contraluz. Evite luz direta atrás do rosto.",
    "poor_lighting": "Iluminação inadequada. Posicione-se em um local mais claro.",
    "blurry_frame": "Imagem desfocada. Mantenha o rosto parado e tente novamente.",
    "face_too_small": "Aproxime o rosto da câmera.",
    "encoding_failed": "Não foi possível gerar a leitura biométrica.",
    "invalid_encoding": "Leitura biométrica inválida.",
    "no_registered_faces": "Nenhuma biometria está cadastrada nesta estação.",
    "unknown_face": "Rosto não reconhecido nesta empresa e obra.",
    "ambiguous_face": "Este rosto corresponde a mais de um cadastro. Solicite ao administrador que remova a biometria duplicada.",
    "company_scope_required": "Informe a empresa antes de selecionar uma obra.",
    "station_scope_missing": "A estação de ponto não possui empresa configurada.",
    "station_company_not_found": "A empresa configurada para esta estação não foi encontrada.",
    "station_worksite_not_found": "A obra configurada para esta estação não foi encontrada.",
    "challenge_invalid": "Desafio inválido. Reinicie a verificação.",
    "challenge_expired": "O desafio expirou. Reinicie a verificação.",
    "challenge_purpose_mismatch": "Desafio incompatível com esta operação.",
    "challenge_subject_mismatch": "Desafio incompatível com este usuário.",
}

VOICE_GUIDANCE = {
    "no_face": ("Não encontrei seu rosto. Olhe de frente para a câmera e centralize no guia.", "reposition"),
    "multiple_faces": ("Tem mais de uma pessoa na câmera. Fique apenas você na frente do equipamento.", "reposition"),
    "too_dark": ("Está muito escuro. Dê um passo para um local mais claro e tente de novo.", "improve_light"),
    "too_bright": ("A luz atrás de você está muito forte. Vire um pouco de lado ou vá para a sombra.", "improve_light"),
    "poor_lighting": ("A iluminação não ajudou. Procure um ponto com luz de frente para o rosto.", "improve_light"),
    "blurry_frame": ("A imagem saiu tremida. Segure o rosto parado por dois segundos e tente de novo.", "hold_still"),
    "face_too_small": ("Você está um pouco longe. Chegue mais perto até o rosto preencher o guia.", "move_closer"),
    "liveness_failed": ("Não confirmei presença ao vivo. Olhe de frente para a câmera e mexa levemente a cabeça.", "hold_still"),
    "inconsistent_face": ("Houve movimento demais na captura. Fique parado olhando para a câmera e tente de novo.", "hold_still"),
    "insufficient_quality_frames": ("A leitura não ficou nítida. Melhore a luz, tire óculos escuros ou boné e tente novamente.", "improve_light"),
    "unknown_face": ("Não reconheci seu rosto. Tire óculos escuros ou boné e tente outra vez; se continuar, avise o encarregado.", "contact_admin"),
    "ambiguous_face": ("Encontrei mais de um cadastro parecido. Procure o administrador para revisar sua biometria.", "contact_admin"),
    "no_registered_faces": ("Ainda não há biometria cadastrada nesta estação. Procure o RH ou encarregado.", "contact_admin"),
    "duplicate_punch": ("Seu ponto já foi registrado agora há pouco. Aguarde alguns segundos antes de bater de novo.", "wait"),
    "challenge_expired": ("O tempo da verificação acabou. Vamos tentar novamente.", "retry"),
}


def _guidance_for(code: str | None, retry_after_seconds: int | None = None) -> dict:
    voice_prompt, recovery_action = VOICE_GUIDANCE.get(
        code or "",
        ("Não foi possível concluir agora. Centralize o rosto na câmera e tente novamente.", "retry"),
    )
    if code == "duplicate_punch" and retry_after_seconds:
        voice_prompt = f"Seu ponto já foi registrado. Aguarde {retry_after_seconds} segundos antes de bater novamente."
    return {
        "voice_prompt": voice_prompt,
        "recovery_action": recovery_action,
        "escalate_live_after": 2,
    }


def _optional_positive_int(field_name):
    raw_value = request.form.get(field_name)
    if raw_value in (None, ""):
        return None
    try:
        value = int(raw_value)
    except (TypeError, ValueError):
        return None
    return value if value > 0 else None


def _configured_station_scope():
    company_slug = (
        current_app.config.get("PUNCH_COMPANY_SLUG")
        or os.environ.get("PUNCH_COMPANY_SLUG")
        or os.environ.get("PILOT_COMPANY_SLUG")
    )
    worksite_code = (
        current_app.config.get("PUNCH_WORKSITE_CODE")
        or os.environ.get("PUNCH_WORKSITE_CODE")
        or os.environ.get("PILOT_WORKSITE_CODE")
    )

    if not company_slug:
        if os.environ.get("APP_ENV", "development").lower() in {"pilot", "production"}:
            return None, None, "station_scope_missing"
        return None, None, None

    company = Company.query.filter_by(slug=company_slug, active=True).first()
    if company is None:
        return None, None, "station_company_not_found"

    if not worksite_code:
        return company.id, None, None

    worksite = Worksite.query.filter_by(
        company_id=company.id,
        code=worksite_code,
        active=True,
    ).first()
    if worksite is None:
        return None, None, "station_worksite_not_found"
    return company.id, worksite.id, None


def _finish_punch(result, punch_type, started, liveness_payload=None):
    if result.user is None:
        increment_metric("punch_recognition_failure_total")
        return jsonify(
            status="error",
            code=result.reason,
            message=ERROR_MESSAGES.get(result.reason, "Rosto não reconhecido."),
            guidance=_guidance_for(result.reason),
            processing_ms=int((time.monotonic() - started) * 1000),
        ), 422

    now = datetime.utcnow()
    duplicate = check_duplicate_punch(
        user_id=result.user.id,
        now=now,
        window_seconds=int(current_app.config.get("PUNCH_DUPLICATE_WINDOW_SECONDS", 60)),
    )
    if duplicate.blocked:
        return jsonify(
            status="error",
            code="duplicate_punch",
            message="Aguarde antes de registrar um novo ponto.",
            retry_after_seconds=duplicate.retry_after_seconds,
            guidance=_guidance_for("duplicate_punch", duplicate.retry_after_seconds),
            processing_ms=int((time.monotonic() - started) * 1000),
        ), 409

    record = Ponto.from_user(result.user, tipo=punch_type, timestamp=now)
    db.session.add(record)
    db.session.commit()

    processing_ms = int((time.monotonic() - started) * 1000)
    target_ms = int(current_app.config.get("PUNCH_TARGET_MILLISECONDS", 8000))
    increment_metric("punch_target_met_total" if processing_ms <= target_ms else "punch_target_missed_total")
    return jsonify(
        status="ok",
        message=f"{punch_type.title()} registrada com sucesso para {result.user.name or result.user.username}.",
        user={"id": result.user.id, "name": result.user.name or result.user.username},
        punch={"id": record.id, "tipo": record.tipo, "timestamp": record.timestamp.isoformat()},
        liveness=liveness_payload,
        match_distance=result.distance,
        processing_ms=processing_ms,
        target_met=processing_ms <= target_ms,
    ), 201


@bp.route("/punch", methods=["GET"])
def punch():
    live_enabled = is_punch_live_assistant_enabled()
    response = make_response(
        render_template(
            "punch.html",
            punch_live_assistant_enabled=live_enabled,
        )
    )
    if live_enabled:
        response.headers["Permissions-Policy"] = "camera=(self), microphone=(self), geolocation=()"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; script-src 'self'; style-src 'self'; "
            "connect-src 'self' wss://generativelanguage.googleapis.com; "
            "img-src 'self' data: blob:; media-src 'self' blob:; "
            "object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
        )
    return response


@bp.route("/local-ca.crt", methods=["GET"])
def local_ca_certificate():
    certificate = Path(current_app.root_path) / "instance" / "certs" / "potiguar-local-ca.crt"
    if not certificate.is_file():
        return jsonify(error="certificate_not_ready"), 404
    return send_file(
        certificate,
        mimetype="application/x-x509-ca-cert",
        as_attachment=True,
        download_name="potiguar-local-ca.crt",
        max_age=0,
    )


@bp.route("/punch/challenge", methods=["GET"])
def punch_challenge():
    payload = issue_challenge("punch")
    payload.update(
        {
            "action": "PASSIVE_FACE_SEQUENCE",
            "prompt": "Mantenha o rosto centralizado e olhe para a câmera.",
            "frame_count": int(current_app.config.get("PUNCH_LIVE_FRAME_COUNT", 6)),
            "capture_interval_ms": int(current_app.config.get("PUNCH_LIVE_CAPTURE_INTERVAL_MS", 180)),
        }
    )
    return jsonify(payload)


@bp.route("/punch", methods=["POST"])
def punch_submit():
    started = time.monotonic()
    punch_type = request.form.get("tipo", "").upper()

    if punch_type not in ALLOWED_TYPES:
        return jsonify(status="error", message="Tipo de ponto inválido."), 400

    legacy_image = request.files.get("image")
    if current_app.config.get("TESTING") and legacy_image is not None and legacy_image.filename:
        company_id = _optional_positive_int("company_id")
        worksite_id = _optional_positive_int("worksite_id")
        if request.form.get("worksite_id") not in (None, "") and worksite_id is None:
            return jsonify(status="error", message="Obra inválida."), 400
        if request.form.get("company_id") not in (None, "") and company_id is None:
            return jsonify(status="error", message="Empresa inválida."), 400
        if worksite_id is not None and company_id is None:
            return jsonify(status="error", code="company_scope_required", message=ERROR_MESSAGES["company_scope_required"]), 400
        result = recognize_registered_user(
            legacy_image.stream,
            tolerance=float(current_app.config.get("FACE_MATCH_TOLERANCE", 0.6)),
            company_id=company_id,
            worksite_id=worksite_id,
        )
        return _finish_punch(result, punch_type, started, liveness_payload=None)

    company_id, worksite_id, scope_error = _configured_station_scope()
    if scope_error:
        current_app.logger.error("punch_station_scope_error code=%s", scope_error)
        return jsonify(
            status="error",
            code=scope_error,
            message=ERROR_MESSAGES[scope_error],
        ), 503

    challenge_id = request.form.get("challenge_id", "")
    if not challenge_id:
        return jsonify(status="error", code="challenge_invalid", message=ERROR_MESSAGES["challenge_invalid"]), 400
    challenge_ok, challenge_reason = consume_challenge(challenge_id, "punch")
    if not challenge_ok:
        return jsonify(status="error", code=challenge_reason, message=ERROR_MESSAGES[challenge_reason]), 400

    liveness = analyze_passive_face_liveness(request.files.getlist("frames"))
    if not liveness.passed:
        increment_metric("punch_liveness_failure_total")
        return jsonify(
            status="error",
            code=liveness.reason,
            message=ERROR_MESSAGES.get(liveness.reason, "Captura facial não confirmada."),
            guidance=_guidance_for(liveness.reason),
            processing_ms=int((time.monotonic() - started) * 1000),
        ), 422

    increment_metric("punch_liveness_success_total")
    result = recognize_encoding(
        liveness.encoding,
        tolerance=float(current_app.config.get("FACE_MATCH_TOLERANCE", 0.6)),
        company_id=company_id,
        worksite_id=worksite_id,
    )
    return _finish_punch(
        result,
        punch_type,
        started,
        liveness_payload={
            "passed": True,
            "method": "passive_multiframe",
            "quality_score": liveness.quality_score,
        },
    )
