import io
import unittest

import numpy as np
from PIL import Image
from werkzeug.datastructures import FileStorage

from app.passive_liveness import analyze_passive_face_liveness
from main import create_app


def _jpeg(array):
    output = io.BytesIO()
    Image.fromarray(array.astype(np.uint8)).save(output, format="JPEG", quality=92)
    return output.getvalue()


def _solid_frames(value: int, count: int = 6):
    rgb = np.full((100, 100, 3), value, dtype=np.uint8)
    payload = _jpeg(rgb)
    return [
        FileStorage(stream=io.BytesIO(payload), filename=f"frame-{i}.jpg")
        for i in range(count)
    ]


def _moving_sharp_frames(count: int = 6):
    base = np.indices((100, 100)).sum(axis=0) % 2
    frames = []
    for index in range(count):
        shifted = np.roll(base, index + 1, axis=1)
        rgb = np.repeat((shifted * 180 + 35)[:, :, None], 3, axis=2)
        frames.append(FileStorage(stream=io.BytesIO(_jpeg(rgb)), filename=f"frame-{index}.jpg"))
    return frames


def test_passive_liveness_reports_too_dark(app, monkeypatch):
    monkeypatch.setattr(
        "app.passive_liveness.face_recognition.face_locations",
        lambda image, number_of_times_to_upsample, model: [(10, 90, 90, 10)],
    )
    with app.app_context():
        result = analyze_passive_face_liveness(_solid_frames(10))
    assert result.passed is False
    assert result.reason == "too_dark"


def test_passive_liveness_reports_too_bright(app, monkeypatch):
    monkeypatch.setattr(
        "app.passive_liveness.face_recognition.face_locations",
        lambda image, number_of_times_to_upsample, model: [(10, 90, 90, 10)],
    )
    with app.app_context():
        result = analyze_passive_face_liveness(_solid_frames(250))
    assert result.passed is False
    assert result.reason == "too_bright"


def test_passive_liveness_reports_face_too_small(app, monkeypatch):
    monkeypatch.setattr(
        "app.passive_liveness.face_recognition.face_locations",
        lambda image, number_of_times_to_upsample, model: [(45, 55, 55, 45)],
    )
    with app.app_context():
        result = analyze_passive_face_liveness(_moving_sharp_frames())
    assert result.passed is False
    assert result.reason == "face_too_small"


def test_passive_liveness_reports_blurry_frame(app, monkeypatch):
    monkeypatch.setattr(
        "app.passive_liveness.face_recognition.face_locations",
        lambda image, number_of_times_to_upsample, model: [(10, 90, 90, 10)],
    )
    with app.app_context():
        result = analyze_passive_face_liveness(_solid_frames(128))
    assert result.passed is False
    assert result.reason == "blurry_frame"


class PunchLiveGuidePhase1Tests(unittest.TestCase):
    def test_punch_html_exposes_live_guide_controls(self):
        app = create_app({"TESTING": True})
        with app.test_client() as client:
            response = client.get("/punch")
        self.assertEqual(response.status_code, 200)
        html = response.get_data(as_text=True)
        for token in (
            'id="face-guide"',
            'data-guide-state="idle"',
            'id="guide-caption"',
            'id="toggle-voice"',
            'id="toggle-auto-capture"',
        ):
            self.assertIn(token, html)

    def test_punch_liveness_error_includes_guidance_payload(self):
        app = create_app({"TESTING": True, "WTF_CSRF_ENABLED": False})
        with app.test_client() as client:
            ch = client.get("/punch/challenge").get_json()
            frames = _solid_frames(10)
            data = {
                "challenge_id": ch["challenge_id"],
                "tipo": "ENTRADA",
                "frames": [(f.stream, f.filename) for f in frames],
            }
            resp = client.post("/punch", data=data, content_type="multipart/form-data")
        self.assertEqual(resp.status_code, 422)
        payload = resp.get_json()
        self.assertEqual(payload["status"], "error")
        self.assertIn("guidance", payload)
        self.assertIn("voice_prompt", payload["guidance"])
        self.assertIn("recovery_action", payload["guidance"])
        self.assertEqual(payload["guidance"]["escalate_live_after"], 2)


if __name__ == "__main__":
    unittest.main()
