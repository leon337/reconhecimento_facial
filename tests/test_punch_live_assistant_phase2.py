import tempfile
import unittest
from unittest.mock import patch

from main import create_app


class PunchLiveAssistantPhase2Tests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)

    def _app(self, **overrides):
        config = {
            "TESTING": True,
            "WTF_CSRF_ENABLED": False,
            "PUNCH_LIVE_ASSISTANT_ENABLED": True,
            "COPILOT_GEMINI_API_KEY": "fake-test-key",
            "PUNCH_LIVE_DAILY_LIMIT": 5,
        }
        config.update(overrides)
        app = create_app(config)
        app.instance_path = self._tmp.name
        return app

    def test_disabled_by_default_returns_503(self):
        app = create_app({"TESTING": True, "WTF_CSRF_ENABLED": False})
        with app.test_client() as client:
            resp = client.post(
                "/punch/assistant/session-token",
                json={"error_code": "too_dark", "punch_type": "ENTRADA"},
            )
        self.assertEqual(resp.status_code, 503)

    def test_station_token_required_when_configured(self):
        app = self._app(PUNCH_STATION_TOKEN="estacao-segura-123")
        with app.test_client() as client:
            resp = client.post(
                "/punch/assistant/session-token",
                json={"error_code": "too_dark", "punch_type": "ENTRADA"},
            )
        self.assertEqual(resp.status_code, 403)

    def test_rejects_extra_pii_fields(self):
        app = self._app()
        with app.test_client() as client:
            resp = client.post(
                "/punch/assistant/session-token",
                json={"error_code": "too_dark", "cpf": "12345678900"},
            )
        self.assertEqual(resp.status_code, 400)

    def test_issues_audio_only_ephemeral_token_with_contextual_instruction(self):
        app = self._app(PUNCH_STATION_TOKEN="estacao-segura-123")
        with patch("app.punch.assistant.provision_live_token", return_value="auth_tokens/ephemeral-xyz"):
            with app.test_client() as client:
                resp = client.post(
                    "/punch/assistant/session-token",
                    headers={"X-Potiguar-Station-Token": "estacao-segura-123"},
                    json={
                        "error_code": "too_dark",
                        "consecutive_failures": 2,
                        "punch_type": "ENTRADA",
                    },
                )
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertEqual(data["token"], "auth_tokens/ephemeral-xyz")
        self.assertEqual(data["model"], "gemini-4-live")
        self.assertTrue(data["audio_only"])
        self.assertEqual(data["auto_close_seconds"], 30)
        self.assertIn("too_dark", data["system_instruction"])
        self.assertIn("Nunca peça CPF", data["system_instruction"])

    def test_cooldown_blocks_burst_requests(self):
        app = self._app()
        with patch("app.punch.assistant.provision_live_token", return_value="auth_tokens/ephemeral-1"):
            with app.test_client() as client:
                r1 = client.post(
                    "/punch/assistant/session-token",
                    json={"error_code": "manual_help", "punch_type": "SAIDA"},
                )
                r2 = client.post(
                    "/punch/assistant/session-token",
                    json={"error_code": "manual_help", "punch_type": "SAIDA"},
                )
        self.assertEqual(r1.status_code, 200)
        self.assertEqual(r2.status_code, 429)

    def test_punch_html_shows_help_button_only_when_enabled(self):
        app_off = create_app({"TESTING": True})
        with app_off.test_client() as client:
            html_off = client.get("/punch").get_data(as_text=True)
        self.assertIn('data-assistant-enabled="0"', html_off)

        app_on = self._app()
        with app_on.test_client() as client:
            resp_on = client.get("/punch")
            html_on = resp_on.get_data(as_text=True)
        self.assertIn('data-assistant-enabled="1"', html_on)
        self.assertIn('id="help-live-assistant"', html_on)
        self.assertIn('id="punch-feedback-overlay"', html_on)
        self.assertIn('id="feedback-employee-name"', html_on)
        self.assertIn("punch-live-assistant.js", html_on)
        self.assertIn("microphone=(self)", resp_on.headers.get("Permissions-Policy", ""))
        self.assertIn("wss://generativelanguage.googleapis.com", resp_on.headers.get("Content-Security-Policy", ""))


if __name__ == "__main__":
    unittest.main()
