"""USB/device filesystem ownership with board-specific physical recovery.

Registration or explicit settings enable OTA. Feather D1 HIGH at hard reset or XIAO D9 LOW recovers USB
write access. Never enable concurrent host/device filesystem writes.
"""

import os
import board
import digitalio
import storage
from gate_ota_config import auto_allowed, ota_enabled, read_config

mode = "usb"
setting = os.getenv("OTA_ENABLED")
config = None
device_id = ""
if setting is None:
    import microcontroller

    config = read_config(microcontroller.nvm)
    device_id = "".join("{:02x}".format(value) for value in microcontroller.cpu.uid[-3:])
if auto_allowed(setting):
    if board.board_id == "seeed_xiao_esp32_s3_sense":
        recovery_pin, pressed_value, pull = board.D9, False, digitalio.Pull.UP
    elif board.board_id == "adafruit_feather_esp32s3_reverse_tft":
        recovery_pin, pressed_value, pull = board.D1, True, digitalio.Pull.DOWN
    else:
        recovery_pin = None
    if recovery_pin is not None:
        with digitalio.DigitalInOut(recovery_pin) as recovery:
            recovery.switch_to_input(pull=pull)
            if bool(recovery.value) == pressed_value:
                mode = "maintenance"
            elif ota_enabled(setting, config, device_id, board.board_id):
                storage.remount("/", readonly=False)
                mode = "ota"
print("GATE_BOOT mode=" + mode)
