"""Automatic OTA credentials must never compromise USB recovery or hold leases."""

import contextlib
import io
import json
from pathlib import Path
import runpy
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, mock_open, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.append(str(ROOT / "circuitpython/lib"))
import device_enrollment

FEATHER = "adafruit_feather_esp32s3_reverse_tft"
XIAO = "seeed_xiao_esp32_s3_sense"
TOKEN = "ab" * 32


def identity(device="343536", board=FEATHER):
    return {"deviceId": device, "boardId": board, "token": TOKEN}


def registered():
    return {
        "wifi_networks": [],
        "pairing_secret": "01" * 32,
        "registration_complete": True,
        "registration_acknowledged": True,
        "ota": identity(),
    }


def record(config, magic=b"GATE3"):
    payload = json.dumps(config).encode()
    size = 2 if magic == b"GATE3" else 1
    result = bytearray(4096)
    result[:5] = magic
    result[5 : 5 + size] = len(payload).to_bytes(size, "big")
    result[5 + size : 5 + size + len(payload)] = payload
    return result


class OTAConfigTests(unittest.TestCase):
    def helper(self):
        try:
            import gate_ota_config
        except ImportError:
            self.fail("boot requires a lightweight validated NVM OTA configuration helper")
        return gate_ota_config

    def test_automatic_identity_requires_ack_proof_and_exact_physical_binding(self):
        helper = self.helper()
        config = registered()
        self.assertTrue(helper.ota_enabled(None, config, "343536", FEATHER))
        for key in ("registration_complete", "registration_acknowledged", "pairing_secret"):
            invalid = dict(config)
            invalid.pop(key)
            self.assertFalse(helper.ota_enabled(None, invalid, "343536", FEATHER))
        for device, board in (("ffffff", FEATHER), ("343536", XIAO), ("343536", "unknown")):
            self.assertFalse(helper.ota_enabled(None, config, device, board))
        for value in (0, "0", "garbage", False):
            self.assertFalse(helper.ota_enabled(value, config, "343536", FEATHER))

    def test_optional_identity_rejects_corruption_and_does_not_replace_existing_token(self):
        helper = self.helper()
        config = registered()
        self.assertEqual(helper.apply_ota(config, {"ota": identity()}, "343536", FEATHER), config)
        for ota in (
            None,
            [],
            {},
            dict(identity(), token="short"),
            identity("ffffff"),
            identity(board=XIAO),
        ):
            with self.subTest(ota=ota), self.assertRaises(ValueError):
                helper.apply_ota(config, {"ota": ota}, "343536", FEATHER)
        with self.assertRaises(ValueError):
            helper.apply_ota(config, {"ota": dict(identity(), token="cd" * 32)}, "343536", FEATHER)
        self.assertEqual(helper.apply_ota(config, {}, "343536", FEATHER), config)

    def test_bounded_reader_accepts_legacy_wifi_and_rejects_corrupt_records(self):
        helper = self.helper()
        self.assertEqual(helper.read_config(record(registered())), registered())
        for magic in (b"GATE1", b"GATE2"):
            config = {"ssid": "Example", "password": ""}
            self.assertEqual(helper.read_config(record(config, magic)), config)
        corrupt = record(registered())
        corrupt[5:7] = b"\xff\xff"
        for nvm in (bytearray(), bytearray(4096), corrupt, b"GATE3\x00\x01x", record([])):
            self.assertIsNone(helper.read_config(nvm))

    def test_boot_preserves_legacy_enable_and_opt_out(self):
        helper = self.helper()
        for setting in (1, "1"):
            self.assertTrue(helper.ota_enabled(setting, None, "343536", FEATHER))
        self.assertFalse(helper.ota_enabled("0", registered(), "343536", FEATHER))
        self.assertFalse(helper.ota_enabled("1", registered(), "343536", "unknown"))

    def test_new_payload_metadata_is_sent_for_provision_complete_and_maintenance(self):
        for action in (None, "complete", "maintenance"):
            try:
                result = device_enrollment.registration_payload(
                    "343536",
                    "01" * 32,
                    action,
                    app_version="1.1.1",
                    base_version="1.0.16",
                    board_id=FEATHER,
                    ota_auto=True,
                )
            except TypeError:
                self.fail("new registration payload must request automatic OTA enrollment")
            self.assertTrue(result["ota_auto"])
            self.assertEqual(result["base_version"], "1.0.16")
            self.assertEqual(result["board_id"], FEATHER)

    def test_boot_nvm_ownership_and_physical_recovery_priority(self):
        for board, pressed, writable, mode in (
            (FEATHER, False, True, "ota"),
            (FEATHER, True, False, "maintenance"),
            (XIAO, False, False, "maintenance"),
            (XIAO, True, True, "ota"),
        ):
            config = registered()
            config["ota"] = identity(board=board)
            storage, digitalio = MagicMock(), MagicMock()
            digitalio.DigitalInOut.return_value.__enter__.return_value.value = pressed
            modules = {
                "storage": storage,
                "digitalio": digitalio,
                "board": SimpleNamespace(board_id=board, D1="D1", D9="D9"),
                "microcontroller": SimpleNamespace(
                    nvm=record(config), cpu=SimpleNamespace(uid=b"123456")
                ),
            }
            output = io.StringIO()
            with (
                patch.dict(sys.modules, modules),
                patch("os.getenv", return_value=None),
                contextlib.redirect_stdout(output),
            ):
                runpy.run_path(str(ROOT / "circuitpython/boot.py"))
            self.assertEqual(storage.remount.called, writable)
            self.assertIn("GATE_BOOT mode=" + mode, output.getvalue())
            self.assertNotIn(TOKEN, output.getvalue())

    def test_unenrolled_recovery_boot_retains_maintenance_marker_for_future_registration(self):
        storage, digitalio = MagicMock(), MagicMock()
        digitalio.DigitalInOut.return_value.__enter__.return_value.value = True
        modules = {
            "storage": storage,
            "digitalio": digitalio,
            "board": SimpleNamespace(board_id=FEATHER, D1="D1", D9="D9"),
            "microcontroller": SimpleNamespace(
                nvm=bytearray(4096), cpu=SimpleNamespace(uid=b"123456")
            ),
        }
        output = io.StringIO()
        with (
            patch.dict(sys.modules, modules),
            patch("os.getenv", return_value=None),
            contextlib.redirect_stdout(output),
        ):
            runpy.run_path(str(ROOT / "circuitpython/boot.py"))
        self.assertIn("GATE_BOOT mode=maintenance", output.getvalue())
        storage.remount.assert_not_called()


class OTARuntimeTests(unittest.TestCase):
    def setUp(self):
        from test_regressions import ConfigTests

        ConfigTests.setUp(self, board_id=FEATHER)
        self.app.microcontroller.reset = MagicMock()
        self.app.microcontroller.nvm = bytearray(4096)
        self.app.CONFIG_SIZE = 4096

    def test_provisioning_persists_optional_identity_but_waits_for_ack(self):
        body = {
            "deviceId": "343536",
            "username": "user",
            "password": "example",  # pragma: allowlist secret — synthetic test credential
            "commandTopic": "gate/v1/devices/343536/command",
            "statusTopic": "gate/v1/devices/343536/status",
            "ota": identity(),
        }
        response = MagicMock(status_code=200)
        response.json.return_value = body
        session = MagicMock()
        session.post.return_value = response
        with (
            patch.object(self.app.ssl, "create_default_context"),
            patch("builtins.open", mock_open(read_data="public root")),
            patch.object(self.app.adafruit_requests, "Session", return_value=session),
            patch("os.getenv", return_value=None),
        ):
            config = self.app.registration_request(
                object(), {"pairing_secret": "01" * 32, "wifi_networks": []}
            )
        self.assertEqual(config["ota"], identity())
        self.assertFalse(config["registration_acknowledged"])
        self.assertTrue(session.post.call_args.kwargs["json"]["ota_auto"])
        response.close.assert_called_once()

    def test_completion_and_maintenance_persist_identity_before_activation(self):
        config = dict(registered())
        config.pop("ota")
        config["registration_acknowledged"] = False
        with patch.object(
            self.app,
            "registration_request",
            return_value={"state": "registered", "ota": identity()},
        ):
            self.assertTrue(self.app.complete_registration(object(), config))
        self.assertEqual(self.app.load_config()["ota"], identity())
        self.assertTrue(config["registration_acknowledged"])
        config.pop("ota")
        client = MagicMock()
        with patch.object(self.app, "registration_request", return_value={"ota": identity()}):
            self.assertFalse(self.app.check_maintenance(object(), config, client))
        self.assertEqual(config["ota"], identity())
        self.assertEqual(self.app.load_config()["ota"], identity())
        self.app.microcontroller.reset.assert_not_called()

    def test_repeated_maintenance_identity_never_rewrites_nvm(self):
        config = registered()
        self.app.save_config(config)
        with (
            patch.object(self.app, "registration_request", return_value={"ota": identity()}),
            patch.object(self.app, "save_config") as save,
        ):
            for _ in range(2):
                self.assertFalse(self.app.check_maintenance(object(), config, MagicMock()))
        save.assert_not_called()

    def test_unsaved_or_unacknowledged_identity_never_activates_after_interrupted_save(self):
        config = registered()
        storage = SimpleNamespace(getmount=lambda _: SimpleNamespace(readonly=True))
        for saved in (None, dict(config, registration_acknowledged=False)):
            client = MagicMock()
            with (
                patch.dict(sys.modules, {"storage": storage}),
                patch("os.getenv", return_value=None),
                patch("builtins.open", mock_open(read_data="GATE_BOOT mode=usb\n")),
                patch.object(self.app, "load_config", return_value=saved),
            ):
                self.assertFalse(self.app.activate_registered_ota(config, client))
            client.poll.assert_not_called()
            self.app.microcontroller.reset.assert_not_called()

    def test_bad_private_response_cannot_be_persisted_or_logged(self):
        config = registered()
        config.pop("ota")
        for ota in (identity("ffffff"), identity(board=XIAO), dict(identity(), token="bad")):
            output = io.StringIO()
            with (
                patch.object(self.app, "registration_request", return_value={"ota": ota}),
                patch.object(self.app, "save_config") as save,
                contextlib.redirect_stdout(output),
            ):
                with self.assertRaises(ValueError):
                    self.app.check_maintenance(object(), config, MagicMock())
            save.assert_not_called()
            self.assertNotIn("ota", config)
            self.assertNotIn(TOKEN, output.getvalue())

    def test_activation_drains_mqtt_rechecks_hold_and_hard_resets_only_idle_usb_boot(self):
        if not hasattr(self.app, "activate_registered_ota"):
            self.fail("registered OTA activation must be deferred through a safe idle point")
        config = registered()
        self.app.save_config(config)
        client = MagicMock()
        storage = SimpleNamespace(getmount=lambda _: SimpleNamespace(readonly=True))
        with (
            patch.dict(sys.modules, {"storage": storage}),
            patch("os.getenv", return_value=None),
            patch("builtins.open", mock_open(read_data="CircuitPython\nGATE_BOOT mode=usb\n")),
        ):
            with patch.object(self.app.hold, "active", return_value=True):
                self.assertFalse(self.app.activate_registered_ota(config, client))
            client.poll.assert_not_called()
            with patch.object(self.app.hold, "active", side_effect=[False, True]):
                self.assertFalse(self.app.activate_registered_ota(config, client))
            self.app.microcontroller.reset.assert_not_called()
            events = []
            client.poll.side_effect = lambda: events.append("poll")
            client.close.side_effect = lambda: events.append("close")
            self.app.microcontroller.reset.side_effect = lambda: events.append("reset")
            with patch.object(self.app.hold, "active", return_value=False):
                self.assertTrue(self.app.activate_registered_ota(config, client))
            self.assertEqual(events, ["poll", "close", "reset"])
        self.assertEqual(self.app.load_config(), config)

    def test_activation_never_leaves_maintenance_unknown_opt_out_or_device_owned_boot(self):
        if not hasattr(self.app, "activate_registered_ota"):
            self.fail("automatic activation must preserve physical maintenance boot ownership")
        config = registered()
        self.app.save_config(config)
        for marker, setting, readonly in (
            ("maintenance", None, True),
            ("", None, True),
            ("usb", "0", True),
            ("ota", None, False),
        ):
            self.app.ota_activation_boot = None
            self.app.ota_store = MagicMock() if marker == "ota" else None
            client = MagicMock()
            storage = SimpleNamespace(getmount=lambda _: SimpleNamespace(readonly=readonly))
            with (
                patch.dict(sys.modules, {"storage": storage}),
                patch("os.getenv", return_value=setting),
                patch("builtins.open", mock_open(read_data="GATE_BOOT mode=" + marker + "\n")),
            ):
                self.assertFalse(self.app.activate_registered_ota(config, client))
            client.poll.assert_not_called()
            self.app.microcontroller.reset.assert_not_called()

    def test_activation_resumes_after_setup_registration_in_device_owned_boot(self):
        config = registered()
        self.app.save_config(config)
        client = MagicMock()
        storage = SimpleNamespace(getmount=lambda _: SimpleNamespace(readonly=False))
        with (
            patch.dict(sys.modules, {"storage": storage}),
            patch("os.getenv", return_value=None),
            patch("builtins.open", mock_open(read_data="GATE_BOOT mode=ota\n")),
        ):
            self.assertTrue(self.app.activate_registered_ota(config, client))
        self.app.microcontroller.reset.assert_called_once()

    def test_failed_mqtt_drain_or_close_never_resets_and_preserves_durable_identity(self):
        config = registered()
        self.app.save_config(config)
        storage = SimpleNamespace(getmount=lambda _: SimpleNamespace(readonly=True))
        for failure in ("poll", "close"):
            client = MagicMock()
            getattr(client, failure).side_effect = OSError("network failure")
            with (
                patch.dict(sys.modules, {"storage": storage}),
                patch("os.getenv", return_value=None),
                patch("builtins.open", mock_open(read_data="GATE_BOOT mode=usb\n")),
            ):
                with self.assertRaises(OSError):
                    self.app.activate_registered_ota(config, client)
            self.app.microcontroller.reset.assert_not_called()
            self.assertEqual(self.app.load_config(), config)

    def test_automatic_loader_starts_only_after_ack_with_device_write_ownership(self):
        config = registered()
        self.app.save_config(config)
        self.app.microcontroller.watchdog = MagicMock()
        store = MagicMock(state={"outcome": "current"})
        store.begin_boot.return_value = (None, None)
        storage = SimpleNamespace(getmount=lambda _: SimpleNamespace(readonly=False))
        watchdog = SimpleNamespace(WatchDogMode=SimpleNamespace(RESET="reset"))
        with (
            patch.dict(sys.modules, {"storage": storage, "watchdog": watchdog}),
            patch("os.getenv", return_value=None),
            patch("gate_ota.UpdateStore", return_value=store),
        ):
            self.app.initialize_application()
        self.assertIs(self.app.ota_store, store)
        store.begin_boot.assert_called_once()

    def test_ota_http_uses_private_nvm_identity_and_manual_settings_remain_preferred(self):
        self.app.save_config(registered())
        self.app.ota_store = MagicMock(state={"trial": None, "floor": 0})
        self.app.ota_next_check = 0
        self.app.wifi.radio.connected = True
        for setting, expected in (
            ({}, TOKEN),
            ({"OTA_ENABLED": "1", "OTA_DEVICE_ID": "343536", "OTA_TOKEN": "cd" * 32}, "cd" * 32),
        ):
            self.app.ota_http = None
            self.app.ota_next_check = 0
            http = MagicMock()
            http.request.return_value = None
            output = io.StringIO()
            with (
                patch("os.getenv", side_effect=lambda key: setting.get(key)),
                patch.object(
                    self.app.adafruit_connection_manager,
                    "get_radio_socketpool",
                    return_value=object(),
                ),
                patch("gate_http.DeviceHTTP", return_value=http) as constructor,
                contextlib.redirect_stdout(output),
            ):
                self.app.ota_service(None, MagicMock())
            self.assertEqual(constructor.call_args.args[1:], ("343536", expected))
            self.assertNotIn(TOKEN, output.getvalue())
            self.assertNotIn(expected, output.getvalue())

    def test_restart_setup_preserves_private_ota_identity_and_does_not_enable_before_new_ack(self):
        from gate_setup import cleared_setup_config, pending_reset_config

        result = cleared_setup_config(pending_reset_config(registered(), "ef" * 32), "ef" * 32)
        self.assertEqual(result["ota"], identity())
        self.assertEqual(result["pairing_secret"], "01" * 32)
        self.assertNotIn("registration_acknowledged", result)


if __name__ == "__main__":
    unittest.main()
