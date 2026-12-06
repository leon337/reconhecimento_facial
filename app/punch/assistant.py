"""Provisionamento seguro de sessão Gemini Live (somente áudio) para ajuda no /punch.

Regras de engenharia e privacidade:
- Nunca recebe imagem, vídeo, nome, CPF ou biometria do funcionário.
- Aceita apenas metadados sanitizados do erro de captura (error_code, punch_type, etc.).
- Desabilitado por padrão (fail-closed); em produção/piloto exige station_token.
- Aplica cooldown por sessão + cota diária atômica em SQLite.
"""
from __future__ import annotations

import hmac
import os
import time

from flask import current_app, jsonify, request, session

from app.copilot.demo_quota import (
    DemoQuotaReached,
    DemoQuotaUnavailable,
    reserve_session,
)
from app.copilot.live import LiveProvisioningError, provision_live_token
from app.copilot.routes import _api_key, _no_cache
from app.punch import bp

PUNCH_LIVE_MODEL = "gemini-3.8-live"
PUNCH_LIVE_AUTO_CLOSE_SECONDS = 30
ALLOWED_REQUEST_KEYS = frozenset({
    "error_code",
    "consecutive_failures",
    "punch_type",
    "retry_after_seconds",
})
ALLOWED_ERROR_CODES = frozenset({
    "manual_help",
    "no_face",
    "multiple_faces",
    "too_dark",
    "too_bright",
    "poor_lighting",
    "blurry_frame",
    "face_too_small",
    "liveness_failed",
    "inconsistent_face",
    "insufficient_quality_frames",
    "unknown_face",
    "ambiguous_face",
    "no_registered_faces",
    "duplicate_punch",
    "challenge_expired",
    "camera_error",
    "timeout",
    "network_error",
})


def is_punch_live_assistant_enabled() -> bool:
    if current_app.config.get("PUNCH_LIVE_ASSISTANT_ENABLED") is True:
        return True
    return os.environ.get("POTIGUAR_PUNCH_LIVE_ASSISTANT_ENABLED", "0") == "1"


def _configured_station_token() -> str:
    return (
        current_app.config.get("PUNCH_STATION_TOKEN")
        or os.environ.get("POTIGUAR_PUNCH_STATION_TOKEN")
        or ""
    ).strip()


def _build_system_instruction(
    error_code: str,
    consecutive_failures: int,
    punch_type: str,
    retry_after_seconds: int | None,
) -> str:
    context_lines = [
        "Você é a atendente de voz da Potiguar na estação de registro de ponto facial.",
        "Fale em português do Brasil, com tom acolhedor, objetivo e frases curtas (no máximo 2 frases por resposta).",
        "Nunca peça CPF, RG, senha ou dados pessoais do funcionário.",
        f"Tipo de marcação selecionado: {punch_type}.",
        f"Situação atual: código '{error_code}', falhas seguidas: {consecutive_failures}.",
    ]
    if error_code == "duplicate_punch" and retry_after_seconds:
        context_lines.append(
            f"O funcionário acabou de bater o ponto e precisa aguardar {retry_after_seconds} segundos."
        )
    elif consecutive_failures >= 3 or error_code in {"unknown_face", "ambiguous_face", "no_registered_faces"}:
        context_lines.append(
            "Oriente tirar óculos escuros/boné, tentar em boa luz e, se persistir, procurar o encarregado ou RH para revisar a biometria."
        )
    else:
        context_lines.append(
            "Dê uma orientação prática e imediata de luz, distância, centralização ou espera, conforme o código de erro."
        )
    return " ".join(context_lines)


@bp.post("/punch/assistant/session-token")
def punch_assistant_session_token():
    """Emite token efêmero Gemini Live somente áudio para recuperação no /punch."""
    if not is_punch_live_assistant_enabled():
        return _no_cache(jsonify(error="Assistente de voz ao vivo não habilitado nesta estação.")), 503

    app_env = os.environ.get("APP_ENV", "development").lower()
    expected_station_token = _configured_station_token()
    if app_env in {"production", "pilot"} and not expected_station_token:
        return _no_cache(jsonify(error="Estação sem token configurado para assistente ao vivo.")), 503
    if expected_station_token:
        provided = (request.headers.get("X-Potiguar-Station-Token") or "").strip()
        if not provided or not hmac.compare_digest(provided, expected_station_token):
            return _no_cache(jsonify(error="Token de estação ausente ou inválido.")), 403

    key = _api_key()
    if not key:
        return _no_cache(jsonify(error="Serviço de voz IA não configurado.")), 503

    if not request.is_json:
        return _no_cache(jsonify(error="Envie JSON.")), 415
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return _no_cache(jsonify(error="Payload inválido.")), 400
    extra_keys = set(body.keys()) - ALLOWED_REQUEST_KEYS
    if extra_keys:
        return _no_cache(jsonify(error="Campos não permitidos na solicitação.")), 400

    error_code = str(body.get("error_code") or "manual_help").strip()
    if error_code not in ALLOWED_ERROR_CODES:
        return _no_cache(jsonify(error="Código de diagnóstico inválido.")), 400

    punch_type = str(body.get("punch_type") or "ENTRADA").upper()
    if punch_type not in {"ENTRADA", "SAIDA"}:
        return _no_cache(jsonify(error="Tipo de marcação inválido.")), 400

    try:
        consecutive_failures = int(body.get("consecutive_failures", 0))
    except (TypeError, ValueError):
        return _no_cache(jsonify(error="Contador de falhas inválido.")), 400
    if not 0 <= consecutive_failures <= 20:
        return _no_cache(jsonify(error="Contador de falhas fora do intervalo.")), 400

    retry_raw = body.get("retry_after_seconds")
    retry_after_seconds = None
    if retry_raw is not None:
        try:
            retry_after_seconds = int(retry_raw)
        except (TypeError, ValueError):
            return _no_cache(jsonify(error="Tempo de espera inválido.")), 400
        if not 0 <= retry_after_seconds <= 3600:
            return _no_cache(jsonify(error="Tempo de espera fora do intervalo.")), 400

    now = time.time()
    if now - float(session.get("punch_live_last_token_at", 0)) < 15:
        return _no_cache(jsonify(error="Aguarde alguns segundos antes de abrir outra ajuda por voz.")), 429
    session["punch_live_last_token_at"] = now

    quota_raw = (
        current_app.config.get("PUNCH_LIVE_DAILY_LIMIT")
        or os.environ.get("POTIGUAR_PUNCH_LIVE_DAILY_LIMIT")
        or "30"
    )
    try:
        limit = int(quota_raw)
        if not 1 <= limit <= 500:
            raise ValueError("limite inválido")
        reserve_session(current_app.instance_path, limit, category="voice")
    except DemoQuotaReached:
        return _no_cache(jsonify(error="Limite diário de ajuda por voz atingido nesta estação.")), 429
    except (ValueError, DemoQuotaUnavailable):
        current_app.logger.warning("punch.live_assistant.quota_unavailable")
        return _no_cache(jsonify(error="Controle de cota da estação indisponível.")), 503

    try:
        token = provision_live_token(key, PUNCH_LIVE_MODEL)
    except LiveProvisioningError:
        current_app.logger.warning("punch.live_assistant.provision_failed")
        return _no_cache(jsonify(error="Não foi possível conectar ao assistente de voz ao vivo.")), 502

    instruction = _build_system_instruction(
        error_code=error_code,
        consecutive_failures=consecutive_failures,
        punch_type=punch_type,
        retry_after_seconds=retry_after_seconds,
    )
    return _no_cache(
        jsonify(
            token=token,
            model=PUNCH_LIVE_MODEL,
            audio_only=True,
            auto_close_seconds=PUNCH_LIVE_AUTO_CLOSE_SECONDS,
            system_instruction=instruction,
        )
    )
