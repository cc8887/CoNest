#!/usr/bin/env python3
"""CoNest O5 — Custom CoNest 640x480 touch UI backed by headless o5-harness-rs.

Keeps /root/o5_config.json untouched so the official MiniCPM-O Harness entry
stays 100% stock, while this entry renders CoNest's own touch UI and drives
the official Rust hardware-AEC full-duplex engine via `--headless`.
"""
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading
import time
from PIL import Image

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from o5_engine import (  # noqa: E402
    BridgeSnapshot,
    CoNestBridgeClient,
    O5_BIN_DEFAULT,
    O5_CONFIG_DEFAULT,
    O5_LOG_DEFAULT,
    O5HeadlessProcess,
    RECOMMENDED_VOLUME,
    clamp_volume,
    load_conest_config,
    save_output_volume,
)
from o5_ui import O5Panel, O5ViewState  # noqa: E402

STOCK_O5_ENTRY = Path("/maixapp/apps/map_omni_cam2/main.py")
OTA_ROOT = Path(os.environ.get("MODELBEST_ROOT", "/maixapp/modelbest"))
BUSY_FILE = Path(os.environ.get("MODELBEST_BUSY_FILE", str(OTA_ROOT / "run" / "busy")))
BINDING_FILE = Path(os.environ.get("MAP_STATE_DIR", "/root/.config/modelbest")) / "binding.json"


def _escape_launcher() -> bool:
    """Leave launcher.service cgroup and stop launcher_daemon so display/camera stay ours."""
    try:
        cgroup = Path("/proc/self/cgroup").read_text(encoding="utf-8", errors="ignore")
        if "launcher.service" not in cgroup:
            return False
        Path("/sys/fs/cgroup/cgroup.procs").write_text(str(os.getpid()), encoding="utf-8")
    except OSError:
        return False
    try:
        os.setsid()
    except OSError:
        pass
    try:
        subprocess.run(
            ["pkill", "-9", "-f", "launcher_daemon"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=2,
        )
    except (OSError, subprocess.TimeoutExpired):
        pass
    time.sleep(0.35)
    return True


def _restore_launcher() -> None:
    try:
        subprocess.Popen(
            ["systemctl", "start", "launcher.service"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    except OSError:
        pass


def _write_busy() -> None:
    if not (OTA_ROOT.is_dir() or BUSY_FILE.parent.is_dir()):
        return
    try:
        BUSY_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = BUSY_FILE.with_name(f"{BUSY_FILE.name}.{os.getpid()}")
        tmp.write_text(str(os.getpid()), encoding="utf-8")
        os.replace(str(tmp), str(BUSY_FILE))
    except OSError:
        pass


def _release_busy() -> None:
    try:
        if BUSY_FILE.is_file() and BUSY_FILE.read_text(encoding="utf-8").strip() == str(os.getpid()):
            BUSY_FILE.unlink()
    except OSError:
        pass


def _has_binding(cfg: dict) -> bool:
    if os.environ.get("MODELBEST_API_KEY", "").strip():
        return True
    if str(cfg.get("foreground", {}).get("apiKey") or "").strip():
        return True
    return BINDING_FILE.is_file()


class CoNestO5Controller:
    """State controller connecting touch actions, headless O5 engine, and CoNest LAN bridge."""

    def __init__(
        self,
        *,
        config_path: Path = O5_CONFIG_DEFAULT,
        engine: O5HeadlessProcess | None = None,
        bridge: CoNestBridgeClient | None = None,
        has_stock_o5: bool | None = None,
        persist_volume=save_output_volume,
    ):
        self.config_path = Path(config_path)
        self.base_cfg = load_conest_config(self.config_path)
        self.engine = engine or O5HeadlessProcess(
            bin_path=O5_BIN_DEFAULT,
            log_path=Path(os.environ.get("CONEST_O5_LOG", str(O5_LOG_DEFAULT))),
            feeder_path=HERE / "conest_cam_feeder.py",
        )
        self.bridge = bridge or CoNestBridgeClient.from_config(self.base_cfg)
        self._persist_volume = persist_volume

        vol = clamp_volume(int(self.base_cfg.get("audio", {}).get("outputVolume", RECOMMENDED_VOLUME)))
        self.state = O5ViewState(
            volume=vol,
            has_stock_o5=STOCK_O5_ENTRY.is_file() if has_stock_o5 is None else has_stock_o5,
            binding_ok=_has_binding(self.base_cfg),
            bridge=BridgeSnapshot(host_label=self.bridge.host_label),
        )
        self.running = True
        self.switch_stock = False
        self._return_page = "home"
        self._dirty = True
        self._lock = threading.Lock()
        self._next_poll = 0.0
        self._polling = False

    def _set_notice(self, text: str, now: float, duration: float = 3.5) -> None:
        self.state.notice = text
        self.state.notice_until = now + duration
        self._dirty = True

    def trigger_bridge_refresh(self) -> None:
        if self._polling:
            return
        self._polling = True

        def _worker():
            try:
                snap = self.bridge.fetch_snapshot()
                with self._lock:
                    self.state.bridge = snap
                    self._dirty = True
            finally:
                self._polling = False

        threading.Thread(target=_worker, daemon=True).start()

    def _run_cancel(self, scope: str, now: float) -> None:
        def _worker():
            ok = self.bridge.cancel_candidate(scope=scope)
            snap = self.bridge.fetch_snapshot()
            with self._lock:
                self.state.bridge = snap
                self.state.notice = "已撤销候选" if ok else "撤销失败，请检查主机"
                self.state.notice_until = time.monotonic() + 3.0
                self._dirty = True

        threading.Thread(target=_worker, daemon=True).start()
        self._set_notice("正在撤销…", now, 1.5)

    def _start_session(self, mode: str, now: float) -> None:
        if not self.state.binding_ok:
            self._set_notice("请先切原版完成 MAP 扫码绑定", now, 4.0)
            return
        self.state.mode = mode
        self.state.preview_image = None
        self.state.page = "live"
        try:
            self.engine.start(self.base_cfg, mode=mode, output_volume=self.state.volume)
            self.state.telemetry = self.engine.telemetry
        except OSError:
            self.state.page = "home"
            self._set_notice("启动 O5 引擎失败", now, 4.0)
        self._dirty = True

    def _stop_session(self, now: float) -> None:
        self.engine.stop()
        self.state.preview_image = None
        self.state.telemetry = self.engine.telemetry
        self.state.telemetry.phase = "idle"
        self.state.page = "home"
        self._set_notice("通话已结束，麦和镜头已关闭", now, 3.0)
        self.trigger_bridge_refresh()

    def _change_volume(self, delta: int, now: float) -> None:
        new_vol = clamp_volume(self.state.volume + delta)
        if new_vol == self.state.volume:
            return
        self.state.volume = new_vol
        self.base_cfg.setdefault("audio", {})["outputVolume"] = new_vol
        try:
            self._persist_volume(new_vol, self.config_path)
        except OSError:
            pass
        self._dirty = True

    def handle_action(self, action: str | None, now: float | None = None) -> None:
        if not action:
            return
        t = time.monotonic() if now is None else now
        if action == "dismiss_alarm":
            self.state.timer_alarm = False
            self._dirty = True
            return
        if action == "exit":
            self.engine.stop()
            self.running = False
            return
        if action == "switch_stock":
            self.engine.stop()
            self.switch_stock = True
            self.running = False
            return
        if action == "start_video":
            self._start_session("video", t)
            return
        if action == "start_audio":
            self._start_session("audio", t)
            return
        if action == "end_call":
            self._stop_session(t)
            return
        if action == "toggle_mode":
            next_mode = "audio" if self.state.mode == "video" else "video"
            self._start_session(next_mode, t)
            return
        if action == "reconnect":
            self._start_session(self.state.mode, t)
            return
        if action == "open_drafts":
            self._return_page = self.state.page if self.state.page in ("home", "live") else "home"
            self.state.page = "drafts"
            self.trigger_bridge_refresh()
            self._dirty = True
            return
        if action == "open_tools":
            self._return_page = "home"
            self.state.page = "tools"
            self.trigger_bridge_refresh()
            self._dirty = True
            return
        if action == "open_timer":
            self._return_page = self.state.page if self.state.page in ("home", "tools") else "home"
            self.state.page = "timer"
            self._dirty = True
            return
        if action == "back":
            self.state.page = self._return_page if (self._return_page == "live" and self.engine.is_running()) else "home"
            self._dirty = True
            return
        if action == "refresh_drafts":
            self.trigger_bridge_refresh()
            self._dirty = True
            return
        if action == "cancel_latest":
            self._run_cancel("latest", t)
            return
        if action == "cancel_all":
            self._run_cancel("all", t)
            return
        if action == "vol_down":
            self._change_volume(-2, t)
            return
        if action == "vol_up":
            self._change_volume(2, t)
            return
        if action == "vol_reset":
            self._change_volume(RECOMMENDED_VOLUME - self.state.volume, t)
            return
        if action == "timer_less":
            self.state.timer_seconds = max(60, self.state.timer_remaining(t) - 60)
            self.state.timer_deadline = None
            self._dirty = True
            return
        if action == "timer_more":
            self.state.timer_seconds = min(3600, self.state.timer_remaining(t) + 60)
            self.state.timer_deadline = None
            self._dirty = True
            return
        if action == "timer_toggle":
            if self.state.timer_deadline is None:
                self.state.timer_deadline = t + max(1, self.state.timer_seconds)
            else:
                self.state.timer_seconds = self.state.timer_remaining(t)
                self.state.timer_deadline = None
            self._dirty = True
            return
        if action == "timer_reset":
            self.state.timer_seconds = 180
            self.state.timer_deadline = None
            self.state.timer_alarm = False
            self._dirty = True

    def tick(self, now: float | None = None) -> bool:
        t = time.monotonic() if now is None else now
        changed = False
        if self.state.timer_deadline is not None and t >= self.state.timer_deadline:
            self.state.timer_deadline = None
            self.state.timer_seconds = 180
            self.state.timer_alarm = True
            changed = True

        if self.state.page == "live" or self.engine.is_running():
            if self.engine.poll(t):
                self.state.telemetry = self.engine.telemetry
                changed = True
                if self.state.telemetry.phase == "tool_calling":
                    self._next_poll = min(self._next_poll, t + 0.5)
            frame = self.engine.read_preview()
            if frame is not None:
                w, h, raw = frame
                self.state.preview_image = Image.frombytes("RGB", (w, h), raw)
                changed = True

        poll_interval = 1.6 if self.state.page in ("live", "drafts") else 4.0
        if t >= self._next_poll:
            self._next_poll = t + poll_interval
            self.trigger_bridge_refresh()

        with self._lock:
            if self._dirty:
                self._dirty = False
                changed = True
        return changed

    def shutdown(self) -> None:
        self.engine.stop()


def main() -> int:
    os.umask(0o077)
    cfg_path = Path(os.environ.get("CONEST_O5_CONFIG", str(O5_CONFIG_DEFAULT)))
    if not O5_BIN_DEFAULT.is_file() or not cfg_path.is_file():
        print("CoNest O5: missing o5-harness-rs or /root/o5_conest_config.json", file=sys.stderr, flush=True)
        return 1

    escaped = _escape_launcher()
    _write_busy()

    from maix import app, display, image, touchscreen

    panel = O5Panel(HERE / "icon.png")
    screen = display.Display(width=640, height=480)
    touch = touchscreen.TouchScreen()
    ctrl = CoNestO5Controller(config_path=cfg_path)
    signal.signal(signal.SIGTERM, lambda *_: setattr(ctrl, "running", False))
    signal.signal(signal.SIGINT, lambda *_: setattr(ctrl, "running", False))

    down = True  # Ignore any press carried over from the desktop launcher.
    last_render = 0.0
    try:
        while ctrl.running and not app.need_exit():
            x, y, pressed = touch.read()
            clicked = bool(pressed) and not down
            down = bool(pressed)
            now = time.monotonic()
            if clicked:
                ctrl.handle_action(panel.hit(x, y), now)
            dirty = ctrl.tick(now)
            min_interval = 0.12 if ctrl.state.page == "live" else 0.45
            if clicked or dirty or (now - last_render >= min_interval):
                canvas = panel.render(ctrl.state, now)
                screen.show(image.from_bytes(640, 480, image.Format.FMT_RGB888, canvas.tobytes()))
                last_render = now
            time.sleep(0.01)
    finally:
        ctrl.shutdown()
        try:
            touch.close()
        except Exception:
            pass
        try:
            screen.close()
        except Exception:
            pass
        _release_busy()
        time.sleep(0.35)

    if ctrl.switch_stock and STOCK_O5_ENTRY.is_file():
        os.execv(sys.executable, [sys.executable, str(STOCK_O5_ENTRY)])
    if escaped:
        _restore_launcher()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
