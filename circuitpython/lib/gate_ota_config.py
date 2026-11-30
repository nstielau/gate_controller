"""Boot-safe NVM/OTA selection, without allocating pins or importing the loader."""

import json


BOARDS = ("seeed_xiao_esp32_s3_sense", "adafruit_feather_esp32s3_reverse_tft")


def read_config(nvm):
    """Read bounded GATE1/2/3 records; damaged records leave USB ownership alone."""
    try:
        magic = bytes(nvm[:5])
        if magic == b"GATE3":
            start = 7
            size = int.from_bytes(bytes(nvm[5:7]), "big")
            limit = min(4096, len(nvm))
        elif magic in (b"GATE1", b"GATE2"):
            start = 6
            size = nvm[5]
            limit = min(192 if magic == b"GATE1" else 4096, len(nvm))
        else:
            return None
        if not size or size > limit - start:
            return None
        config = json.loads(bytes(nvm[start : start + size]).decode("utf-8"))
        if isinstance(config, dict) and (
            config.get("ssid") or isinstance(config.get("wifi_networks"), list)
        ):
            return config
    except (ValueError, UnicodeError, IndexError, OSError, RuntimeError):
        pass
    return None


def valid_token(value):
    return (
        isinstance(value, str) and len(value) == 64 and all(c in "0123456789abcdef" for c in value)
    )


def validate_ota(value, device_id, board_id):
    """Bind private credentials to this physical CPU and supported board family."""
    if (
        not isinstance(value, dict)
        or board_id not in BOARDS
        or value.get("deviceId") != device_id
        or value.get("boardId") != board_id
        or not valid_token(value.get("token"))
    ):
        raise ValueError("invalid OTA identity")
    return {"deviceId": device_id, "boardId": board_id, "token": value["token"]}


def apply_ota(config, response, device_id, board_id):
    result = dict(config or {})
    if "ota" in response:
        ota = validate_ota(response["ota"], device_id, board_id)
        if "ota" in result and result["ota"] != ota:
            raise ValueError("OTA identity replacement refused")
        result["ota"] = ota
    return result


def automatic_identity(config, device_id, board_id):
    if (
        not config
        or config.get("registration_complete") is not True
        or config.get("registration_acknowledged") is not True
        or not valid_token(config.get("pairing_secret"))
    ):
        return None
    try:
        return validate_ota(config.get("ota"), device_id, board_id)
    except ValueError:
        return None


def auto_allowed(setting):
    # Unrecognized settings fail closed; explicit zero always wins over NVM.
    return setting is None or setting in (1, "1")


def ota_enabled(setting, config, device_id, board_id):
    if board_id not in BOARDS or not auto_allowed(setting):
        return False
    # Preserve existing USB settings-based enrollment/ownership.
    return setting in (1, "1") or automatic_identity(config, device_id, board_id) is not None
