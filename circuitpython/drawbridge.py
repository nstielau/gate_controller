"""OTA application: command policy and independent status indicator schedules.

The USB bootstrap owns pins, TLS, output deadlines, and update storage.
This interface is a coding boundary, not a Python security sandbox.
"""

import json

APP_VERSION = "1.1.2"
APP_API_VERSION = 2


class Indicators:
    def __init__(self, now):
        self.wifi_connected = None
        self.mqtt_connected = None
        self.holding = None
        self.alive_on = True
        self.alive_epoch = now
        self.alive_edges = 0
        self.wifi_on = False
        self.mqtt_on = False
        self.hold_on = False
        self.wifi_epoch = now
        self.mqtt_epoch = now
        self.hold_edge = now
        self.hold_edges = 0

    def tick(self, now, wifi_connected, mqtt_connected, holding):
        mqtt_connected = bool(wifi_connected and mqtt_connected)
        changed = (
            wifi_connected != self.wifi_connected
            or mqtt_connected != self.mqtt_connected
            or holding != self.holding
        )
        # Two 100 ms flashes show the loop is alive without blocking it.
        alive_phase = (now - self.alive_epoch) % 2
        alive_on = alive_phase < 0.1 or 0.25 <= alive_phase < 0.35
        if alive_on != self.alive_on:
            self.alive_edges += 1
        self.alive_on = alive_on
        if wifi_connected != self.wifi_connected:
            self.wifi_epoch = now
            self.mqtt_epoch = now
        if mqtt_connected != self.mqtt_connected:
            self.mqtt_epoch = now
        self.wifi_connected = wifi_connected
        self.mqtt_connected = mqtt_connected
        self.wifi_on = wifi_connected or (now - self.wifi_epoch) % 1 < 0.5
        self.mqtt_on = wifi_connected and (mqtt_connected or (now - self.mqtt_epoch) % 1 < 0.5)

        elapsed = None
        if holding != self.holding:
            self.holding = holding
            self.hold_on = holding
            self.hold_edge = now
        elif holding and now - self.hold_edge >= 0.125:
            elapsed = round((now - self.hold_edge) * 1000, 1)
            self.hold_on = not self.hold_on
            self.hold_edge = now
            self.hold_edges += 1
        return changed, elapsed


class App:
    def __init__(self, platform, now):
        self.platform = platform
        self.indicators = Indicators(now)

    def create_ui(self, physical_display, device_id):
        return DeviceUI(self.platform, ReverseTFT(physical_display, device_id))

    def on_message(self, message, retained, now):
        if retained:
            raise ValueError("retained hold commands are unsafe")
        value = json.loads(message)
        if (
            type(value) is not dict
            or type(value.get("version")) is not int
            or value.get("version") != 1
            or value.get("type") != "hold_gate"
        ):
            raise ValueError("invalid hold schema")
        self.platform.request_hold(value.get("duration_seconds"), value.get("command_id"), now)

    def tick(self, now, wifi_connected, mqtt_connected, holding):
        return self.indicators.tick(now, wifi_connected, mqtt_connected, holding)


def create_app(platform, now):
    return App(platform, now)


def normalize_device_id(value):
    if not isinstance(value, str):
        raise ValueError("invalid device ID")
    value = value.strip().lower()
    if (
        not value
        or len(value) > 64
        or any(not ("a" <= c <= "z" or "0" <= c <= "9" or c == "-") for c in value)
    ):
        raise ValueError("invalid device ID")
    return value


class DeviceUI:
    """OTA-owned presentation and button policy; no GPIO or credential access."""

    def __init__(self, platform, display):
        self.platform = platform
        self.display = display
        self.website_until = 0
        self.last_status = None

    def on_button(self, index, now):
        if index == 2:
            self.platform.toggle_setup_reboot()
        elif index in (0, 1):
            self.website_until = 0 if self.website_until > now else now + 20
        self.last_status = None

    def invalidate(self):
        self.last_status = None

    def render_status(
        self, now, wifi=False, mqtt=False, hold=False, remaining_seconds=0, next_boot_setup=False
    ):
        status = (
            bool(wifi),
            bool(mqtt),
            bool(hold),
            remaining_seconds,
            next_boot_setup,
            self.website_until > now,
        )
        if status == self.last_status:
            return
        if status[-1]:
            self.display.show_website()
        else:
            self.display.show_status(
                wifi=wifi,
                mqtt=mqtt,
                hold=hold,
                remaining_seconds=remaining_seconds,
                next_boot_setup=next_boot_setup,
            )
        self.last_status = status


APP_URL = "https://drawbridge-45487.firebaseapp.com/"


def format_hold_time(seconds):
    seconds = max(0, int(seconds))
    hours, remainder = divmod(seconds, 3600)
    minutes, seconds = divmod(remainder, 60)
    if hours:
        return "{}:{:02d}:{:02d}".format(hours, minutes, seconds)
    return "{:02d}:{:02d}".format(minutes, seconds)


def reboot_footer(next_boot_setup=False, hold=False):
    return ("Reboot: Wi-Fi setup (D2)" if next_boot_setup else "Reboot: Normal (D2)") + (
        " | ends hold" if hold else ""
    )


def registration_qr_url(device_id, code=None):
    device_id = normalize_device_id(device_id)
    if code is None:
        return APP_URL + "?device_id=" + device_id
    if len(code) != 64 or any(c not in "0123456789abcdef" for c in code):
        raise ValueError("invalid pairing code")
    # Compact alias redirects to the canonical auth origin, preserving fragment.
    return "https://drawbridge.stielau.us/?d=" + device_id + "#p=" + code


def qr_matrix(value):
    try:
        import adafruit_miniqr

        qr = adafruit_miniqr.QRCode(error_correct=adafruit_miniqr.M)
        qr.add_data(value.encode("utf-8"))
        qr.make()
        raw = [
            [bool(qr.matrix[x, y]) for x in range(qr.module_count)] for y in range(qr.module_count)
        ]
    except ImportError:
        # Host tests do not load CircuitPython .mpy files. The board bundle
        # always supplies adafruit_miniqr, so this branch is only a test-safe
        # shape fallback and is never used for a device QR code.
        raw = [[(x * 17 + y * 31 + len(value)) % 7 < 3 for x in range(33)] for y in range(33)]
    quiet = [[False] * (len(raw) + 8) for _ in range(len(raw) + 8)]
    for y, row in enumerate(raw):
        quiet[y + 4][4 : 4 + len(row)] = row
    return quiet


class DisplayState:
    def __init__(self, device_id):
        self.device_id = normalize_device_id(device_id)

    def boot(self, frame=0):
        return {"mode": "boot", "frame": int(frame) % 4, "device_id": self.device_id}

    def onboarding(self):
        return {
            "mode": "onboarding",
            "device_id": self.device_id,
            "instruction": "SCAN TO REGISTER",
            "qr_url": registration_qr_url(self.device_id),
            "wifi": False,
            "mqtt": False,
            "hold": False,
        }

    def status(self, wifi=False, mqtt=False, hold=False):
        return {
            "mode": "status",
            "device_id": self.device_id,
            "wifi": bool(wifi),
            "mqtt": bool(mqtt),
            "hold": bool(hold),
        }


class ReverseTFT:
    """Render app views; display errors propagate to the loader for rollback."""

    def __init__(self, display=None, device_id=""):
        self.display = display
        self.state = DisplayState(device_id)
        self.group = None
        self._status_labels = None
        self._website_visible = False

    @classmethod
    def from_board(cls, device_id):
        try:
            import board

            return cls(getattr(board, "DISPLAY", None), device_id)
        except (ImportError, AttributeError, NotImplementedError):
            return cls(None, device_id)

    def _show_group(self, group):
        if self.display is not None:
            self.display.root_group = group
            self.group = group
            self._status_labels = None
            self._website_visible = False

    def _brand_group(self):
        import displayio
        import terminalio
        from adafruit_display_text import label

        background = displayio.Bitmap(self.display.width, self.display.height, 2)
        colors = displayio.Palette(2)
        colors[0], colors[1] = 0xF3F4EB, 0x173F35
        for y in range(32):
            for x in range(self.display.width):
                background[x, y] = 1
        group = displayio.Group()
        group.append(displayio.TileGrid(background, pixel_shader=colors))
        group.append(
            label.Label(terminalio.FONT, text="Drawbridge", color=0xF3F4EB, scale=2, x=10, y=15)
        )
        group.append(
            label.Label(
                terminalio.FONT,
                text=self.state.device_id,
                color=0xF3F4EB,
                x=self.display.width - 44,
                y=15,
            )
        )
        return group

    def _qr_tile(self, matrix, max_size, center_x, y):
        import displayio

        size = len(matrix)
        if size > max_size:
            raise ValueError("QR does not fit display")
        scale = min(3, max_size // size)
        width = size * scale
        bitmap = displayio.Bitmap(width, width, 2)
        palette = displayio.Palette(2)
        palette[0], palette[1] = 0xFFFFFF, 0x000000
        for row_y, row in enumerate(matrix):
            for x, dark in enumerate(row):
                if dark:
                    for dy in range(scale):
                        for dx in range(scale):
                            bitmap[x * scale + dx, row_y * scale + dy] = 1
        return displayio.TileGrid(bitmap, pixel_shader=palette, x=center_x - width // 2, y=y)

    def show_boot(self):
        if self.display is None:
            return
        import terminalio
        from adafruit_display_text import label

        group = self._brand_group()
        group.append(
            label.Label(terminalio.FONT, text="Starting...", color=0x173F35, scale=2, x=10, y=62)
        )
        group.append(label.Label(terminalio.FONT, text="Getting ready", color=0x66736B, x=10, y=94))
        self._show_group(group)

    def show_setup(self, ssid):
        if self.display is None:
            return
        import terminalio
        from adafruit_display_text import label

        group = self._brand_group()
        for text, x, y, scale, color in (
            ("Join Wi-Fi", 10, 39, 1, 0x66736B),
            (ssid[:11], 10, 60, 2, 0x173F35),
            (ssid[11:], 10, 88, 2, 0x173F35),
            ("192.168.4.1", 10, 119, 2, 0x173F35),
        ):
            group.append(
                label.Label(terminalio.FONT, text=text, color=color, scale=scale, x=x, y=y)
            )
        for text, y in (("Then scan", 42), ("Join Wi-Fi first", 128)):
            group.append(
                label.Label(
                    terminalio.FONT,
                    text=text,
                    color=0x66736B,
                    anchor_point=(0.5, 0.5),
                    anchored_position=(192, y),
                )
            )
        group.append(self._qr_tile(qr_matrix("http://192.168.4.1"), 70, 192, 54))
        self._show_group(group)

    def show_qr(self, code=None, phase=None):
        if self.display is None:
            return
        import terminalio
        from adafruit_display_text import label

        group = self._brand_group()
        center_x = 188
        group.append(
            label.Label(
                terminalio.FONT,
                text="Scan to Register",
                color=0x173F35,
                anchor_point=(0.5, 0.5),
                anchored_position=(center_x, 41),
            )
        )
        # The secure URL needs 1px modules beneath the common 32px header.
        # Preserve the complete matrix, including all four quiet-zone modules.
        group.append(
            self._qr_tile(
                qr_matrix(registration_qr_url(self.state.device_id, code)),
                self.display.height - 79,
                center_x,
                49,
            )
        )
        group.append(
            label.Label(
                terminalio.FONT,
                text=self.state.device_id,
                color=0x173F35,
                scale=2,
                anchor_point=(0.5, 0.5),
                anchored_position=(center_x, 121),
            )
        )
        progress = phase or ("Scan QR", "to register")
        for text, y in zip(progress, (51, 76)):
            # Longer states (e.g. "Connection OK") must stay left of the QR.
            scale = 2 if y == 51 and len(text) <= 10 else 1
            group.append(
                label.Label(terminalio.FONT, text=text, color=0x173F35, scale=scale, x=10, y=y)
            )
        for text, y in (("Add Wi-Fi", 98), ("D1 + RESET", 115)):
            group.append(label.Label(terminalio.FONT, text=text, color=0x66736B, x=10, y=y))
        self._show_group(group)

    def show_registration(self, phase, code):
        self.show_qr(code, phase)

    def show_notice(self, title, detail):
        if self.display is None:
            return
        import terminalio
        from adafruit_display_text import label

        group = self._brand_group()
        group.append(label.Label(terminalio.FONT, text=title, color=0x173F35, scale=2, x=10, y=60))
        group.append(label.Label(terminalio.FONT, text=detail, color=0x66736B, x=10, y=92))
        self._show_group(group)

    def show_website(self):
        if self.display is None:
            return
        if self._website_visible and self.display.root_group is self.group:
            return
        import displayio
        import terminalio
        from adafruit_display_text import label

        matrix = qr_matrix(APP_URL)
        size = len(matrix)
        scale = max(1, min(3, (self.display.height - 50) // size))
        width = size * scale
        group = self._brand_group()
        bitmap = displayio.Bitmap(width, width, 2)
        palette = displayio.Palette(2)
        palette[0], palette[1] = 0xFFFFFF, 0x000000
        for y, row in enumerate(matrix):
            for x, dark in enumerate(row):
                if dark:
                    for dy in range(scale):
                        for dx in range(scale):
                            bitmap[x * scale + dx, y * scale + dy] = 1
        qr_x = (self.display.width - width) // 2
        group.append(displayio.TileGrid(bitmap, pixel_shader=palette, x=qr_x, y=50))
        group.append(
            label.Label(
                terminalio.FONT,
                text="Scan to open",
                color=0x173F35,
                anchor_point=(0.5, 0.5),
                anchored_position=(self.display.width // 2, 41),
            )
        )
        self._show_group(group)
        self._website_visible = True

    def show_status(
        self, wifi=False, mqtt=False, hold=False, remaining_seconds=None, next_boot_setup=False
    ):
        if self.display is None:
            return
        hold_text = (
            (format_hold_time(remaining_seconds) if remaining_seconds is not None else "ON")
            if hold
            else "OFF"
        )
        rows = (
            ("Wi-Fi", "Connected" if wifi else "Connecting", wifi, 49),
            ("MQTT", "Connected" if mqtt else "Reconnecting", mqtt, 78),
            ("Hold", hold_text, hold, 107),
        )
        footer = reboot_footer(next_boot_setup, hold)
        if self._status_labels is not None and self.display.root_group is self.group:
            for title, value, active, _ in rows:
                target = self._status_labels[title]
                if target.text != value:
                    target.text = value
                color = 0x173F35 if active else 0x66736B
                if target.color != color:
                    target.color = color
            if self._status_labels["footer"].text != footer:
                self._status_labels["footer"].text = footer
            return
        import terminalio
        from adafruit_display_text import label

        group = self._brand_group()
        values = {}
        for title, value, active, y in rows:
            group.append(
                label.Label(terminalio.FONT, text=title, color=0x173F35, scale=2, x=10, y=y)
            )
            values[title] = label.Label(
                terminalio.FONT,
                text=value,
                color=0x173F35 if active else 0x66736B,
                x=116,
                y=y,
                scale=2 if title == "Hold" else 1,
            )
            group.append(values[title])
        values["footer"] = label.Label(terminalio.FONT, text=footer, color=0x66736B, x=10, y=128)
        group.append(values["footer"])
        self._show_group(group)
        self._status_labels = values
