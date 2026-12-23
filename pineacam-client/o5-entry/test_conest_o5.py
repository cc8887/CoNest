"""Offline unit tests for CoNest O5 custom UI, log telemetry parser, and headless config builder."""
import json
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from PIL import Image

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from main import CoNestO5Controller  # noqa: E402
from o5_engine import (  # noqa: E402
    BridgeSnapshot,
    O5HeadlessProcess,
    O5Telemetry,
    build_runtime_config,
    extract_conest_mcp,
    parse_log_line,
    settle_telemetry,
)
from o5_ui import O5Panel, O5ViewState, font, wrap_text  # noqa: E402


SAMPLE_CFG = {
    "version": 1,
    "foregroundMemory": {"enabled": True},
    "foreground": {
        "endpoint": "wss://api.modelbest.cn/v1/realtime?model=minicpm-o5-realtime",
        "apiKey": "",
        "protocolVersion": "5",
        "mode": "omni",
        "autoStartSession": False,
    },
    "audio": {
        "outputVolume": 14,
        "echoMode": "swref_axfixed",
        "echoCancel": True,
        "micDuckWhilePlaying": 1.0,
    },
    "video": {"enabled": True, "width": 512, "height": 384, "fps": 15},
    "tools": {
        "custom": {
            "http": [],
            "mcp": [
                {
                    "name": "conest",
                    "endpoint": "http://192.168.0.10:18767/lan/mcp",
                    "headers": {"Authorization": "Bearer tok_unit_test_secret_placeholder"},
                    "tools": ["stage_candidate", "cancel_candidate", "session_status"],
                }
            ],
        }
    },
}


class FakeEngine:
    def __init__(self):
        self.running = False
        self.mode = ""
        self.volume = 0
        self.telemetry = O5Telemetry()
        self.started_calls = []
        self.stop_calls = 0

    def start(self, base_cfg, *, mode, output_volume):
        self.running = True
        self.mode = mode
        self.volume = output_volume
        self.telemetry = O5Telemetry(phase="connecting", started_at=10.0)
        self.started_calls.append((mode, output_volume))

    def poll(self, now=None):
        return False

    def read_preview(self):
        return None

    def is_running(self):
        return self.running

    def stop(self):
        self.running = False
        self.stop_calls += 1


class FakeBridge:
    def __init__(self, items=None):
        self.host_label = "192.168.0.10:18767"
        self.items = list(items or [])
        self.cancelled = []

    def fetch_snapshot(self):
        return BridgeSnapshot(
            online=True,
            host_label=self.host_label,
            pending_count=len(self.items),
            items=list(self.items),
            last_checked=1.0,
        )

    def cancel_candidate(self, scope="latest", draft_id=None):
        self.cancelled.append((scope, draft_id))
        if scope == "all":
            self.items.clear()
        elif self.items:
            self.items.pop()
        return True


class TestO5Engine(unittest.TestCase):
    def test_runtime_config_preserves_aec_and_switches_modes(self):
        video_cfg = build_runtime_config(
            SAMPLE_CFG,
            mode="video",
            output_volume=18,
            camera_feeder_path="/maixapp/apps/conest_o5/conest_cam_feeder.py",
        )
        self.assertEqual(video_cfg["audio"]["echoMode"], "swref_axfixed")
        self.assertEqual(video_cfg["audio"]["outputVolume"], 18)
        self.assertFalse(video_cfg["foregroundMemory"]["enabled"])
        self.assertTrue(video_cfg["foreground"]["autoStartSession"])
        self.assertEqual(video_cfg["foreground"]["mode"], "omni")
        self.assertTrue(video_cfg["video"]["enabled"])
        self.assertEqual(video_cfg["device"]["cameraFeederPath"], "/maixapp/apps/conest_o5/conest_cam_feeder.py")
        self.assertEqual(video_cfg["device"]["displayFeederPath"], "")

        audio_cfg = build_runtime_config(SAMPLE_CFG, mode="audio", output_volume=999)
        self.assertEqual(audio_cfg["foreground"]["mode"], "audio")
        self.assertFalse(audio_cfg["video"]["enabled"])
        self.assertEqual(audio_cfg["device"]["cameraFeederPath"], "")
        self.assertEqual(audio_cfg["audio"]["outputVolume"], 60)  # clamped

    def test_log_parser_tracks_full_duplex_lifecycle_and_scrubs_secrets(self):
        st = O5Telemetry()
        self.assertTrue(parse_log_line("22:00:01 INFO o5.session: state -> Connecting (连接中)", st, 1.0))
        self.assertEqual(st.phase, "connecting")
        self.assertTrue(parse_log_line("22:00:02 INFO o5.session: session.created: id=abc", st, 2.0))
        self.assertTrue(st.connected)
        self.assertEqual(st.phase, "listening")
        self.assertTrue(parse_log_line(
            "22:00:03 INFO o5.audio.helper: hwref: confirmed full duplex, engine=axfixed", st, 3.0
        ))
        self.assertTrue(st.aec_ready)
        self.assertTrue(parse_log_line(
            "22:00:04 INFO o5.main: [口播回合] 好的，已帮你记下紫薯燕麦糊。", st, 4.0
        ))
        self.assertEqual(st.phase, "speaking")
        self.assertIn("紫薯燕麦糊", st.caption)
        self.assertTrue(parse_log_line(
            "22:00:05 INFO o5.audio.helper: hwref: stats mic=-38.5 out=-44.2 dBFS ref_active=28% reduction_when_ref_active=14.6 dB alsa_fill=40ms",
            st, 5.0,
        ))
        self.assertAlmostEqual(st.aec_db, 14.6)
        self.assertEqual(st.phase, "speaking")
        self.assertTrue(parse_log_line("22:00:06 INFO o5.main: [打断] 让位收束，清口播积压", st, 6.0))
        self.assertEqual(st.phase, "interrupted")
        self.assertEqual(st.barge_count, 1)
        self.assertTrue(settle_telemetry(st, 8.0))
        self.assertEqual(st.phase, "listening")
        self.assertTrue(parse_log_line(
            '22:00:09 INFO o5.session: tool_call: mcp_conest_stage_candidate {"item_name":"燕麦糊"}', st, 9.0
        ))
        self.assertEqual(st.phase, "tool_calling")
        self.assertEqual(st.active_tool, "暂存 CoNest 候选")
        # Lines containing Bearer tokens or keys must never be ingested.
        self.assertFalse(parse_log_line("INFO debug: Authorization: Bearer secret123", st, 10.0))

    def test_extract_mcp_and_preview_reader(self):
        origin, auth = extract_conest_mcp(SAMPLE_CFG)
        self.assertEqual(origin, "http://192.168.0.10:18767")
        self.assertTrue(auth.startswith("Bearer "))

        with tempfile.TemporaryDirectory() as tmp:
            preview_file = Path(tmp) / "preview.rgb"
            proc = O5HeadlessProcess(preview_path=preview_file)
            proc.mode = "video"
            self.assertIsNone(proc.read_preview())
            payload = bytes([12, 34, 56]) * (4 * 3)
            preview_file.write_bytes(struct.pack("<III", 4, 3, 1) + payload)
            frame = proc.read_preview()
            self.assertEqual(frame, (4, 3, payload))
            # Same seq returns None to avoid redundant redraws.
            self.assertIsNone(proc.read_preview())


class TestO5UiAndController(unittest.TestCase):
    def test_all_pages_render_640x480_with_valid_hit_targets(self):
        panel = O5Panel(HERE.parent / "icon.png")
        sample_drafts = [
            {"draftId": "1", "revision": 1, "category": "restock", "itemName": "紫薯燕麦糊", "itemCode": "7534"},
            {"draftId": "2", "revision": 2, "category": "task", "itemName": "周末整理书房并检查路由器电源线"},
        ]
        bridge = BridgeSnapshot(online=True, host_label="192.168.0.10:18767", pending_count=2, items=sample_drafts)
        preview = Image.new("RGB", (512, 384), (24, 62, 74))

        for page, mode in [("home", "video"), ("live", "video"), ("live", "audio"), ("drafts", "video"), ("tools", "video"), ("timer", "video")]:
            st = O5ViewState(
                page=page,
                mode=mode,
                volume=14,
                telemetry=O5Telemetry(
                    phase="speaking" if mode == "audio" else "listening",
                    connected=True,
                    aec_ready=True,
                    mic_db=-36.0,
                    aec_db=16.5,
                    caption="好的，我已经帮你把周末整理书房暂存到 CoNest 个人空间，请确认。",
                    started_at=10.0,
                ),
                bridge=bridge,
                preview_image=preview if mode == "video" else None,
            )
            img = panel.render(st, now=95.0)
            self.assertEqual(img.size, (640, 480))
            self.assertEqual(img.mode, "RGB")
            self.assertGreater(len(panel.targets), 0)

        # Verify home launch cards hit accurately.
        st_home = O5ViewState(page="home", bridge=BridgeSnapshot(online=True, host_label="192.168.0.10:18767"))
        panel.render(st_home, now=1.0)
        self.assertEqual(panel.hit(120, 220), "start_video")
        self.assertEqual(panel.hit(450, 220), "start_audio")
        self.assertEqual(panel.hit(570, 35), "exit")

    def test_wrap_text_keeps_full_second_line_and_ellipsizes_overflow(self):
        from PIL import ImageDraw
        d = ImageDraw.Draw(Image.new("RGB", (640, 480)))
        text = "已帮你暂存“周末整理书房”，请到 CoNest 个人空间确认。"
        lines = wrap_text(d, text, font(16), 356, 2)
        self.assertEqual(len(lines), 2)
        self.assertEqual("".join(lines), text)
        overflow = wrap_text(d, "周末整理书房并检查路由器电源线与阳台插座开关状态", font(18), 168, 2)
        self.assertEqual(len(overflow), 2)
        self.assertTrue(overflow[1].endswith("…"))
        self.assertGreater(len(overflow[1]), 4)

    def test_controller_lifecycle_and_volume_persistence(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_file = Path(tmp) / "o5_conest_config.json"
            cfg_file.write_text(json.dumps(SAMPLE_CFG), encoding="utf-8")
            eng = FakeEngine()
            br = FakeBridge([{"draftId": "1", "revision": 1, "category": "restock", "itemName": "鸡蛋"}])
            saved = []
            ctrl = CoNestO5Controller(
                config_path=cfg_file,
                engine=eng,
                bridge=br,
                has_stock_o5=True,
                persist_volume=lambda v, p: saved.append(v) or v,
            )
            ctrl.state.binding_ok = True

            ctrl.handle_action("vol_up", now=1.0)
            self.assertEqual(ctrl.state.volume, 16)
            self.assertEqual(saved, [16])

            ctrl.handle_action("start_video", now=2.0)
            self.assertEqual(ctrl.state.page, "live")
            self.assertEqual(eng.started_calls[-1], ("video", 16))

            ctrl.handle_action("toggle_mode", now=3.0)
            self.assertEqual(ctrl.state.mode, "audio")
            self.assertEqual(eng.started_calls[-1], ("audio", 16))

            ctrl.handle_action("open_drafts", now=4.0)
            self.assertEqual(ctrl.state.page, "drafts")
            ctrl.handle_action("back", now=5.0)
            self.assertEqual(ctrl.state.page, "live")

            ctrl.handle_action("end_call", now=6.0)
            self.assertEqual(ctrl.state.page, "home")
            self.assertFalse(eng.is_running())

            ctrl.handle_action("switch_stock", now=7.0)
            self.assertTrue(ctrl.switch_stock)
            self.assertFalse(ctrl.running)


if __name__ == "__main__":
    unittest.main()
