"""Headless O5 Harness process runner, log parser, and CoNest MCP bridge client.

Zero MaixPy imports so every state transition and protocol helper is unit-testable
on desktop and board alike. Never prints or exposes Bearer tokens or API keys.
"""
from copy import deepcopy
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import re
import signal
import struct
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request

O5_BIN_DEFAULT = Path("/maixapp/modelbest/current/apps/map_omni_cam2/o5-harness-rs")
O5_CONFIG_DEFAULT = Path("/root/o5_conest_config.json")
O5_LOG_DEFAULT = Path("/var/lib/conest-cam/o5_conest.log")
O5_RUNTIME_CONFIG = Path("/tmp/o5_conest_runtime.json")
PREVIEW_SHM_PATH = Path("/dev/shm/conest_o5_preview.rgb")

MIN_VOLUME = 4
MAX_VOLUME = 60
RECOMMENDED_VOLUME = 14

_CTRL_RE = re.compile(r"[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+")
_HWREF_STATS_RE = re.compile(
    r"mic=(-?\d+(?:\.\d+)?)\s+out=(-?\d+(?:\.\d+)?)\s+dBFS\s+ref_active=(\d+)%\s+reduction_when_ref_active=(-?\d+(?:\.\d+)?)\s+dB"
)
_PERF_RE = re.compile(r"CPU\s+(\d+)%.*?wifi\s+(-?\d+)dBm")
_TOOL_RE = re.compile(r"tool_call:\s+([A-Za-z0-9._-]+)")
_SPOKEN_RE = re.compile(r"\[口播回合\]\s*(.+)$")

TOOL_LABELS = {
    "mcp_conest_stage_candidate": "暂存 CoNest 候选",
    "mcp_conest_cancel_candidate": "撤销 CoNest 候选",
    "mcp_conest_session_status": "查询 CoNest 状态",
    "mcp_conest_household_device_list": "查询家庭设备",
    "mcp_conest_household_device_call": "控制家庭设备",
    "web_search": "联网检索",
    "read_web": "读取网页",
}


def sanitize_caption(text: str, max_chars: int = 72) -> str:
    cleaned = _CTRL_RE.sub(" ", text).strip()
    cleaned = re.sub(r"\s+", " ", cleaned)
    return cleaned[:max_chars]


def clamp_volume(volume: int) -> int:
    return max(MIN_VOLUME, min(MAX_VOLUME, int(volume)))


@dataclass
class O5Telemetry:
    """Real-time state derived from headless o5-harness-rs logs."""
    phase: str = "idle"  # idle | connecting | initializing | listening | speaking | interrupted | tool_calling | ended | error
    connected: bool = False
    aec_ready: bool = False
    mic_db: float = -60.0
    out_db: float = -60.0
    ref_active: int = 0
    aec_db: float = 0.0
    cpu_pct: int = 0
    wifi_dbm: int = 0
    caption: str = ""
    active_tool: str = ""
    error: str = ""
    barge_count: int = 0
    last_speaking_at: float = 0.0
    interrupted_until: float = 0.0
    tool_until: float = 0.0
    started_at: float = 0.0


def parse_log_line(line: str, state: O5Telemetry, now: float) -> bool:
    """Parse one o5-harness-rs log line into `state`. Returns True if visibly changed."""
    if not line:
        return False
    # Never copy lines that might contain secrets into visible UI fields.
    if "Bearer " in line or "apiKey" in line or "sk-" in line:
        return False

    changed = False
    if "state -> Connecting" in line or "连接 wss://" in line:
        if not state.connected:
            state.phase = "connecting"
            changed = True
    elif "state -> Initializing" in line or "发送 session.init" in line:
        state.phase = "initializing"
        changed = True
    elif "state -> Ready" in line or "session.created:" in line:
        state.connected = True
        if state.phase in ("idle", "connecting", "initializing"):
            state.phase = "listening"
        changed = True
    elif "confirmed full duplex" in line:
        state.aec_ready = True
        changed = True
    elif "[打断]" in line or "打断：播放缓冲已清空" in line:
        state.phase = "interrupted"
        state.interrupted_until = now + 1.8
        state.barge_count += 1
        changed = True
    elif "未绑定 MAP" in line:
        state.phase = "error"
        state.error = "未绑定 MAP，请先切到原版扫码绑定"
        changed = True
    elif "会话失败:" in line or "连接失败:" in line or "设备签名失败" in line:
        state.phase = "error"
        if "401" in line or "403" in line:
            state.error = "云端鉴权失败，请检查绑定或密钥"
        elif "超时" in line or "timeout" in line.lower():
            state.error = "连接云端超时，请检查 Wi-Fi"
        else:
            state.error = "语音会话连接失败，请重试"
        changed = True
    elif "会话结束" in line or "headless 退出" in line:
        if state.phase != "error":
            state.phase = "ended"
        changed = True

    m_spoken = _SPOKEN_RE.search(line)
    if m_spoken:
        cap = sanitize_caption(m_spoken.group(1), 72)
        if cap:
            state.caption = cap
        state.connected = True
        state.last_speaking_at = now
        if now >= state.interrupted_until:
            state.phase = "speaking"
        changed = True

    m_tool = _TOOL_RE.search(line)
    if m_tool:
        raw_tool = m_tool.group(1)
        state.active_tool = TOOL_LABELS.get(raw_tool, raw_tool[:22])
        state.tool_until = now + 2.4
        state.phase = "tool_calling"
        changed = True

    m_hw = _HWREF_STATS_RE.search(line)
    if m_hw:
        state.mic_db = float(m_hw.group(1))
        state.out_db = float(m_hw.group(2))
        state.ref_active = int(m_hw.group(3))
        state.aec_db = float(m_hw.group(4))
        state.aec_ready = True
        if state.ref_active > 0:
            state.last_speaking_at = now
            if now >= state.interrupted_until and now >= state.tool_until and state.connected:
                state.phase = "speaking"
        elif state.phase == "speaking" and now - state.last_speaking_at >= 0.8:
            state.phase = "listening"
        changed = True

    m_perf = _PERF_RE.search(line)
    if m_perf:
        state.cpu_pct = int(m_perf.group(1))
        state.wifi_dbm = int(m_perf.group(2))
        changed = True

    return changed


def settle_telemetry(state: O5Telemetry, now: float) -> bool:
    """Expire transient interrupted/tool_calling/speaking indicators back to listening."""
    if not state.connected or state.phase in ("idle", "ended", "error"):
        return False
    if state.phase == "interrupted" and now >= state.interrupted_until:
        state.phase = "listening"
        return True
    if state.phase == "tool_calling" and now >= state.tool_until:
        state.phase = "speaking" if now - state.last_speaking_at < 1.2 else "listening"
        return True
    if state.phase == "speaking" and now - state.last_speaking_at >= 2.2 and state.ref_active == 0:
        state.phase = "listening"
        return True
    return False


def build_runtime_config(
    base_cfg: dict,
    *,
    mode: str,
    output_volume: int,
    camera_feeder_path: str = "",
) -> dict:
    """Build a headless runtime config without altering official AEC defaults."""
    cfg = deepcopy(base_cfg)
    is_video = mode == "video"

    fg = cfg.setdefault("foreground", {})
    fg["mode"] = "omni" if is_video else "audio"
    fg["omniMode"] = "video" if is_video else "audio"
    fg["protocolVersion"] = str(fg.get("protocolVersion") or "5")
    fg["autoStartSession"] = True

    mem = cfg.setdefault("foregroundMemory", {})
    mem["enabled"] = False

    audio = cfg.setdefault("audio", {})
    audio.setdefault("echoMode", "swref_axfixed")
    audio.setdefault("echoCancel", True)
    audio.setdefault("micDuckWhilePlaying", 1.0)
    audio["outputVolume"] = clamp_volume(output_volume)

    video = cfg.setdefault("video", {})
    video["enabled"] = is_video
    video.setdefault("width", 512)
    video.setdefault("height", 384)
    video.setdefault("fps", 15)

    device = cfg.setdefault("device", {})
    device["cameraFeederPath"] = str(camera_feeder_path) if (is_video and camera_feeder_path) else ""
    device["displayFeederPath"] = ""
    return cfg


def load_conest_config(path: Path = O5_CONFIG_DEFAULT) -> dict:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def save_output_volume(volume: int, path: Path = O5_CONFIG_DEFAULT) -> int:
    """Persist speaker volume back to /root/o5_conest_config.json with 0600 mode."""
    clamped = clamp_volume(volume)
    cfg = load_conest_config(path)
    cfg.setdefault("audio", {})["outputVolume"] = clamped
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(str(tmp), str(path))
    try:
        os.chmod(str(path), 0o600)
    except OSError:
        pass
    return clamped


def extract_conest_mcp(cfg: dict) -> tuple[str, str]:
    """Return (base_origin, bearer_token) for the `conest` MCP entry, or ('', '')."""
    mcps = cfg.get("tools", {}).get("custom", {}).get("mcp", [])
    if not isinstance(mcps, list):
        return "", ""
    for entry in mcps:
        if isinstance(entry, dict) and entry.get("name") == "conest":
            endpoint = str(entry.get("endpoint") or "").strip()
            headers = entry.get("headers") or {}
            auth = ""
            if isinstance(headers, dict):
                for k, v in headers.items():
                    if str(k).lower() == "authorization":
                        auth = str(v).strip()
                        break
            if endpoint:
                parsed = urllib.parse.urlsplit(endpoint)
                origin = f"{parsed.scheme}://{parsed.netloc}" if parsed.scheme and parsed.netloc else ""
                return origin, auth
    return "", ""


@dataclass
class BridgeSnapshot:
    online: bool = False
    host_label: str = ""
    pending_count: int = 0
    items: list[dict] = field(default_factory=list)
    last_checked: float = 0.0


class CoNestBridgeClient:
    """Lightweight LAN client querying CoNest's device-authenticated `/lan/tools/*` API."""

    def __init__(self, origin: str, auth_header: str, timeout: float = 1.6):
        self.origin = origin.rstrip("/")
        self._auth = auth_header
        self.timeout = timeout
        parsed = urllib.parse.urlsplit(self.origin) if self.origin else None
        self.host_label = parsed.netloc if parsed and parsed.netloc else "未配置"

    @classmethod
    def from_config(cls, cfg: dict) -> "CoNestBridgeClient":
        origin, auth = extract_conest_mcp(cfg)
        return cls(origin, auth)

    def fetch_snapshot(self) -> BridgeSnapshot:
        now = time.monotonic()
        if not self.origin or not self._auth:
            return BridgeSnapshot(online=False, host_label=self.host_label, last_checked=now)
        req = urllib.request.Request(
            f"{self.origin}/lan/tools/session_status",
            data=b"{}",
            headers={
                "Content-Type": "application/json",
                "Authorization": self._auth,
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                if resp.status != 200:
                    return BridgeSnapshot(online=False, host_label=self.host_label, last_checked=now)
                data = json.loads(resp.read().decode("utf-8"))
                items = data.get("items") if isinstance(data.get("items"), list) else []
                return BridgeSnapshot(
                    online=True,
                    host_label=self.host_label,
                    pending_count=int(data.get("pendingCount") or len(items)),
                    items=items,
                    last_checked=now,
                )
        except (urllib.error.URLError, TimeoutError, OSError, ValueError):
            return BridgeSnapshot(online=False, host_label=self.host_label, last_checked=now)

    def cancel_candidate(self, scope: str = "latest", draft_id: str | None = None) -> bool:
        if not self.origin or not self._auth:
            return False
        payload: dict = {"scope": scope}
        if draft_id:
            payload["draft_id"] = draft_id
        req = urllib.request.Request(
            f"{self.origin}/lan/tools/cancel_candidate",
            data=json.dumps(payload).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "Authorization": self._auth,
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return resp.status == 200
        except (urllib.error.URLError, TimeoutError, OSError):
            return False


class O5HeadlessProcess:
    """Lifecycle wrapper around `o5-harness-rs --headless`."""

    def __init__(
        self,
        *,
        bin_path: Path = O5_BIN_DEFAULT,
        log_path: Path = O5_LOG_DEFAULT,
        runtime_config_path: Path = O5_RUNTIME_CONFIG,
        preview_path: Path = PREVIEW_SHM_PATH,
        feeder_path: Path | None = None,
    ):
        self.bin_path = Path(bin_path)
        self.log_path = Path(log_path)
        self.runtime_config_path = Path(runtime_config_path)
        self.preview_path = Path(preview_path)
        self.feeder_path = Path(feeder_path) if feeder_path else Path(__file__).with_name("conest_cam_feeder.py")
        self.proc: subprocess.Popen | None = None
        self.mode = ""
        self.telemetry = O5Telemetry()
        self._log_offset = 0
        self._last_preview_seq = -1

    def start(self, base_cfg: dict, *, mode: str, output_volume: int) -> None:
        self.stop()
        self.mode = mode
        now = time.monotonic()
        self.telemetry = O5Telemetry(phase="connecting", started_at=now)
        self._last_preview_seq = -1

        cfg = build_runtime_config(
            base_cfg,
            mode=mode,
            output_volume=output_volume,
            camera_feeder_path=str(self.feeder_path) if mode == "video" else "",
        )
        self.runtime_config_path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(str(self.runtime_config_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(cfg, f, ensure_ascii=False, indent=2)
            f.write("\n")

        self.log_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            if self.log_path.exists() and self.log_path.stat().st_size > 512 * 1024:
                self.log_path.write_text("", encoding="utf-8")
            self._log_offset = self.log_path.stat().st_size if self.log_path.exists() else 0
        except OSError:
            self._log_offset = 0

        for p in (self.preview_path, Path(f"{self.preview_path}.tmp")):
            try:
                p.unlink()
            except OSError:
                pass

        env = os.environ.copy()
        env["O5_HARNESS_CONFIG"] = str(self.runtime_config_path)
        if mode == "video":
            env["CONEST_PREVIEW_PATH"] = str(self.preview_path)
        else:
            env.pop("CONEST_PREVIEW_PATH", None)

        for exe in (
            self.bin_path,
            self.bin_path.with_name("o5-hwref-capture"),
            self.bin_path.with_name("o5-axera-capture"),
        ):
            try:
                if exe.is_file() and (exe.stat().st_mode & 0o111) != 0o111:
                    exe.chmod(exe.stat().st_mode | 0o755)
            except OSError:
                pass

        cmd = [
            str(self.bin_path),
            "--headless",
            "--mode",
            "omni" if mode == "video" else "audio",
            "--config",
            str(self.runtime_config_path),
            "--log-file",
            str(self.log_path),
        ]
        self.proc = subprocess.Popen(
            cmd,
            cwd=str(self.bin_path.parent) if self.bin_path.parent.is_dir() else None,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=env,
            start_new_session=True,
        )

    def poll(self, now: float | None = None) -> bool:
        """Read incremental log lines & check child health. Returns True on state update."""
        t = time.monotonic() if now is None else now
        changed = False
        try:
            if self.log_path.exists():
                size = self.log_path.stat().st_size
                if size < self._log_offset:
                    self._log_offset = 0
                if size > self._log_offset:
                    with open(self.log_path, "rb") as f:
                        f.seek(self._log_offset)
                        chunk = f.read(65536)
                        self._log_offset += len(chunk)
                    for raw_line in chunk.decode("utf-8", errors="replace").splitlines():
                        if parse_log_line(raw_line, self.telemetry, t):
                            changed = True
        except OSError:
            pass

        if settle_telemetry(self.telemetry, t):
            changed = True

        if self.proc is not None:
            rc = self.proc.poll()
            if rc is not None:
                self.proc = None
                if self.telemetry.phase not in ("ended", "error"):
                    if rc == 0:
                        self.telemetry.phase = "ended"
                    else:
                        self.telemetry.phase = "error"
                        self.telemetry.error = f"引擎已退出（代码 {rc}）"
                    changed = True
        return changed

    def read_preview(self) -> tuple[int, int, bytes] | None:
        """Return (w, h, rgb_bytes) if a newer camera frame is available in tmpfs."""
        if self.mode != "video":
            return None
        try:
            raw = self.preview_path.read_bytes()
        except OSError:
            return None
        if len(raw) < 12:
            return None
        w, h, seq = struct.unpack("<III", raw[:12])
        if seq == self._last_preview_seq:
            return None
        expected = w * h * 3
        if expected <= 0 or len(raw) != 12 + expected:
            return None
        self._last_preview_seq = seq
        return w, h, raw[12:]

    def is_running(self) -> bool:
        return self.proc is not None and self.proc.poll() is None

    def stop(self) -> None:
        proc, self.proc = self.proc, None
        if proc is not None:
            try:
                if proc.poll() is None:
                    try:
                        os.killpg(proc.pid, signal.SIGTERM)
                    except OSError:
                        proc.terminate()
                    try:
                        proc.wait(timeout=2.2)
                    except subprocess.TimeoutExpired:
                        try:
                            os.killpg(proc.pid, signal.SIGKILL)
                        except OSError:
                            proc.kill()
                        proc.wait(timeout=1.5)
            except Exception:
                pass

        for pattern in ("conest_cam_feeder.py", "o5-hwref-capture", "o5-axera-capture"):
            try:
                subprocess.run(
                    ["pkill", "-9", "-f", pattern],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=1.5,
                )
            except (OSError, subprocess.TimeoutExpired):
                pass

        for p in (self.runtime_config_path, self.preview_path, Path(f"{self.preview_path}.tmp")):
            try:
                p.unlink()
            except OSError:
                pass
