"""Integrated continuous-AEC and pause-confirm barge-in tests (no board/ASR needed)."""
from io import StringIO
from contextlib import redirect_stdout
import time
import unittest
from unittest.mock import Mock, patch
import numpy as np
from PIL import ImageFont
from barge import BargeController, SubbandEcho, WebRtcEcho, load_webrtc_echo
from main import Assistant
from media import DuplexFilter
from panel import Panel
from speaker import Speaker
from test_client import LocalLink


def tone_20ms(freq=220., amp=3200., phase=0):
    idx = np.arange(phase, phase + 320, dtype=np.float32)
    return np.rint(amp * np.sin(2. * np.pi * freq * idx / 16000.)).astype("<i2").tobytes()


class WebRtcEchoTests(unittest.TestCase):
    def test_calls_reverse_delay_and_capture_on_every_frame_and_clamps_delay(self):
        order = []
        class Frame:
            def __init__(self, n):
                self.data = memoryview(bytearray(n * 2))
        class Apm:
            def __init__(self, **kw):
                self.kw = kw
            def process_reverse_stream(self, frame):
                order.append(("rev", bytes(frame.data[:4])))
            def set_stream_delay_ms(self, ms):
                order.append(("delay", ms))
            def process_stream(self, frame):
                order.append(("cap", bytes(frame.data[:4])))
                # Prove output returns APM's modified capture frame.
                frame.data[0] = 99
        fake_rtc = Mock()
        fake_rtc.AudioProcessingModule.side_effect = lambda **kw: Apm(**kw)
        fake_rtc.AudioFrame.create.side_effect = lambda sr, ch, n: Frame(n)

        with patch.dict("os.environ", {"CONEST_AEC_DELAY_MS": "999"}):
            echo = WebRtcEcho(rtc_module=fake_rtc)
        self.assertEqual(echo.delay_ms, 250)
        self.assertEqual(echo.apm.kw, dict(
            echo_cancellation=True, noise_suppression=True,
            high_pass_filter=True, auto_gain_control=False))
        out = echo.clean(bytes([5]) * 320, np.full(160, 1000, dtype="<i2").tobytes())
        self.assertEqual(out[0], 99)
        expected_ref = np.full(2, 3000, dtype="<i2").tobytes()
        self.assertEqual(order, [("rev", expected_ref), ("delay", 250), ("cap", bytes([5])*4)])
        echo.close()
        self.assertIsNone(echo.apm)

    def test_load_webrtc_echo_returns_none_cleanly_when_unavailable(self):
        with patch("barge.WebRtcEcho", side_effect=ImportError("no livekit")):
            self.assertIsNone(load_webrtc_echo())

    def test_subband_echo_locks_delay_and_suppresses_zero_waveform_correlation_echo(self):
        """Phase-scrambled (zero waveform correlation) nonlinear echo must lock delay,
        suppress output by >12 dB, and never trigger pause; independent speech cuts."""
        rng = np.random.default_rng(77)
        total = 16000 * 3
        t = np.arange(total, dtype=np.float32) / 16000.0
        env = 0.5 * (1.0 + np.sin(2.0 * np.pi * 3.0 * t)) * (np.sin(2.0 * np.pi * 0.6 * t) > -0.3)
        far = (env * rng.normal(0, 1400, total)).astype(np.float32)
        # Scramble STFT phase -> exact 0 dB linear waveform correlation!
        win = np.hanning(256).astype(np.float32)
        scrambled = np.zeros(total + 256, dtype=np.float32)
        for p in range(0, total - 256, 128):
            X = np.fft.rfft(far[p:p + 256] * win)
            scrambled[p:p + 256] += np.fft.irfft(
                np.abs(X) * np.exp(1j * rng.uniform(-np.pi, np.pi, len(X))), 256
            ).astype(np.float32) * win
        d = 1600  # 100 ms delay
        echo = np.zeros(total + d + 256, dtype=np.float32)
        echo[d:d + total] = 16000.0 * np.tanh((scrambled[:total] * 5.0) / 16000.0)
        echo = echo[:total]

        se = SubbandEcho(use_ns=False)
        dsp = DuplexFilter(echo=se)
        barge = BargeController(enabled=True, vad=False)
        in_pow = out_pow = 0.0
        for frame in range(total // 160):
            now = frame * 0.01
            pos = frame * 160
            part = np.clip(echo[pos:pos + 160] + rng.normal(0, 50, 160), -32768, 32767).astype("<i2").tobytes()
            ref = np.clip(far[pos:pos + 160], -32768, 32767).astype("<i2").tobytes()
            dsp.feed(part, ref, True, duck=True, paused=False)
            if dsp.last_aec_20ms:
                g = dsp.gate
                if frame >= 120:
                    m2 = np.frombuffer(part, "<i2").astype(np.float32)
                    o2 = np.frombuffer(dsp.last_aec_20ms, "<i2").astype(np.float32)
                    in_pow += float(m2 @ m2) * 2
                    out_pow += float(o2 @ o2)
                barge.observe(1, now, now + 0.04, dsp.last_aec_20ms, False, g.floor, True,
                              fraction=g.last_fraction, clean_rms=g.last_clean_rms,
                              ref_active=g.last_ref_active, backend="subband")
        self.assertTrue(se.locked)
        self.assertLessEqual(abs(se.delay_ms - 100.0), 32.0)
        self.assertGreater(se.suppress_db, 12.0)
        self.assertGreater(10.0 * np.log10(max(1.0, in_pow) / max(1.0, out_pow)), 12.0)
        self.assertEqual((barge.pauses, barge.cuts), (0, 0))
        dsp.close()

    def test_subband_echo_direct_push_far_ring_matches_zero_drop_streaming(self):
        """Direct push_far (40 ms blocks) + clean (10 ms blocks) must lock delay
        and suppress zero-correlation echo with zero reference drops."""
        rng = np.random.default_rng(91)
        total = 16000 * 3
        t = np.arange(total, dtype=np.float32) / 16000.0
        env = 0.5 * (1.0 + np.sin(2.0 * np.pi * 2.7 * t)) * (np.sin(2.0 * np.pi * 0.5 * t) > -0.3)
        far = (env * rng.normal(0, 1400, total)).astype(np.float32)
        d = 1280  # 80 ms delay
        echo = np.zeros(total + d + 256, dtype=np.float32)
        echo[d:d + total] = 16000.0 * np.tanh((far * 5.0) / 16000.0)
        echo = echo[:total]

        se = SubbandEcho(use_ns=False)
        dsp = DuplexFilter(echo=se)
        for frame in range(total // 160):
            pos = frame * 160
            if frame % 4 == 0:
                se.push_far(np.clip(far[pos:pos + 640], -32768, 32767).astype("<i2").tobytes())
            part = np.clip(echo[pos:pos + 160], -32768, 32767).astype("<i2").tobytes()
            dsp.feed(part, bytes(320), True, duck=True, paused=False)
        self.assertTrue(se.direct_far)
        self.assertTrue(se.locked)
        self.assertLessEqual(abs(se.delay_ms - 80.0), 32.0)
        self.assertGreater(se.suppress_db, 14.0)
        self.assertLessEqual(dsp.gate.gain, 0.20)
        dsp.close()


class BargeStateMachineTests(unittest.TestCase):
    def test_instant_pause_ignores_settle_echo_then_confirms_cut_in_silence(self):
        b = BargeController(enabled=True, vad=False)
        t = 10.0
        last_play = 10.08
        # 4 voiced 20 ms frames (80 ms) trigger pause.
        for i in range(4):
            t += .02
            state = b.observe(1, t, last_play, tone_20ms(210, 3200, i*320), False, 150., True)
        self.assertEqual(state, "paused")
        self.assertTrue(b.is_paused(1))
        self.assertTrue(b.blocks_playout(1))
        self.assertEqual(b.drain_events(), [("pause", 1)])

        # During SILENT_SETTLE (last_play + 0.18 = 10.26), loud residual must NOT confirm cut.
        while t < last_play + b.SILENT_SETTLE - .02:
            t += .02
            state = b.observe(1, t, last_play, tone_20ms(210, 4000, 0), False, 150., True)
            self.assertEqual(state, "paused")
        self.assertEqual(b.drain_events(), [])

        # Once settled in physical silence, 3 voiced 20 ms frames (60 ms) confirm cut.
        for i in range(3):
            t = max(t + .02, last_play + b.SILENT_SETTLE + i * .02)
            state = b.observe(1, t, last_play, tone_20ms(220, 2600, i*320), False, 150., True)
        self.assertEqual(state, "cut")
        self.assertFalse(b.is_paused(1))
        # Playout stays blocked until UI flushes turn 1 (no 40 ms leak race), but turn 2 is unblocked.
        self.assertTrue(b.blocks_playout(1))
        self.assertFalse(b.blocks_playout(2))
        self.assertEqual(b.drain_events(), [("cut", 1)])
        self.assertEqual((b.pauses, b.resumes, b.cuts), (1, 0, 1))

    def test_transient_or_echo_pause_resumes_cleanly_and_applies_cooldown(self):
        b = BargeController(enabled=True, vad=False)
        t = 20.0
        last_play = 20.08
        for i in range(4):
            t += .02
            b.observe(1, t, last_play, tone_20ms(200, 3400, i*320), False, 150., True)
        self.assertEqual(b.drain_events(), [("pause", 1)])
        # After speaker goes silent, echo vanishes: only low noise / unpitched transient remains.
        rng = np.random.default_rng(7)
        while b.state == "paused":
            t += .02
            noise = rng.normal(0, 90, 320).astype("<i2").tobytes()
            b.observe(1, t, last_play, noise, False, 150., True)
        self.assertEqual(b.state, "idle")
        self.assertFalse(b.blocks_playout(1))
        self.assertEqual(b.drain_events(), [("resume", 1)])
        self.assertEqual((b.pauses, b.resumes, b.cuts), (1, 1, 0))

        # During cooldown, another burst cannot immediately re-pause the same turn.
        for i in range(6):
            t += .02
            self.assertEqual(b.observe(1, t, t, tone_20ms(220, 3400, i*320), False, 150., True), "idle")
        self.assertEqual(b.pauses, 1)

        # A new turn clears cooldown immediately.
        for i in range(4):
            t += .02
            state = b.observe(2, t, t, tone_20ms(220, 3400, i*320), False, 150., True)
        self.assertEqual(state, "paused")

    def test_eight_path_nonlinear_echo_never_false_cuts_while_real_speech_confirms(self):
        """Even if 8-path nonlinear echo triggers a pause on Speex fallback,
        physical silence during pause kills the echo and resumes without cutting;
        overlapping human speech survives silence and confirms cut."""
        rng = np.random.default_rng(1024)
        total = 16000 * 3
        # Periodic far-end speech-like source + 8-path nonlinear room impulse response.
        idx = np.arange(total, dtype=np.float32)
        far_src = (4500 * np.sin(2*np.pi*185*idx/16000) +
                   2200 * np.sin(2*np.pi*370*idx/16000) +
                   rng.normal(0, 600, total)).astype(np.float32)
        taps = [(27+ms)*16 for ms in (0, 4, 9, 16, 24, 35, 52, 75)]
        scales = (1.0, .54, -.43, .28, -.26, .22, .17, -.12)

        def simulate(with_human):
            class PassEcho:
                name = "speex"
                def clean(self, mic, speaker):
                    return mic
                def close(self):
                    pass

            dsp = DuplexFilter(echo=PassEcho())
            barge = BargeController(enabled=True, vad=False)
            dac_ring = np.zeros(total + 4000, dtype=np.float32)
            last_play = 0.
            events = []
            for frame in range(total // 160):
                now = frame * 0.01
                pos = frame * 160
                if not barge.blocks_playout(1):
                    ref_arr = far_src[pos:pos+160] * 0.25
                    last_play = now + 0.01
                else:
                    ref_arr = np.zeros(160, dtype=np.float32)
                for delay, sc in zip(taps, scales):
                    dac_ring[pos+delay:pos+delay+160] += ref_arr * sc
                echo_sig = 7200. * np.tanh((dac_ring[pos:pos+160] * 3.2) / 7200.)
                mic_arr = echo_sig + rng.normal(0, 75, 160)
                if with_human and 16000 <= pos < 36000:
                    human_t = np.arange(pos, pos+160, dtype=np.float32)
                    mic_arr += 3600. * np.sin(2*np.pi*245*human_t/16000.)
                part = np.clip(mic_arr, -32768, 32767).astype("<i2").tobytes()
                ref = np.clip(ref_arr, -32768, 32767).astype("<i2").tobytes()
                paused = barge.blocks_playout(1)
                _, voiced = dsp.feed(part, ref, True, duck=not paused, paused=paused)
                if dsp.last_aec_20ms:
                    gate = dsp.gate
                    near = bool(voiced or (gate.quick and gate.quick[-1] and
                                           gate.harmonics and gate.harmonics[-1]))
                    barge.observe(1, now, last_play, dsp.last_aec_20ms, near, gate.floor, False,
                                  fraction=gate.last_fraction, clean_rms=gate.last_clean_rms,
                                  ref_active=gate.last_ref_active)
                    events.extend(barge.drain_events())
            return events, barge

        neg_events, neg_barge = simulate(with_human=False)
        self.assertNotIn(("cut", 1), neg_events)
        self.assertEqual(neg_barge.cuts, 0)

        pos_events, pos_barge = simulate(with_human=True)
        self.assertIn(("pause", 1), pos_events)
        self.assertIn(("cut", 1), pos_events)
        self.assertEqual(pos_barge.cuts, 1)

    def test_disabling_while_paused_emits_resume_and_unblocks_playout(self):
        b = BargeController(enabled=True, vad=False)
        t = 5.0
        for i in range(4):
            t += .02
            b.observe(3, t, t, tone_20ms(220, 3200, i*320), False, 150., True)
        self.assertTrue(b.is_paused(3))
        b.drain_events()
        b.set_enabled(False)
        self.assertFalse(b.is_paused(3))
        self.assertFalse(b.blocks_playout(3))
        self.assertEqual(b.drain_events(), [("resume", 3)])

    def test_keyboard_typing_and_correlated_loud_echo_never_trigger_pause(self):
        b = BargeController(enabled=True, vad=False)
        rng = np.random.default_rng(123)
        # 1) Rapid keyboard clicks + desk thumps (high crest + high-freq clicks).
        kb = rng.normal(0, 80, 16000 * 3).astype(np.float32)
        for k in range(24):
            pos = k * 2000 + int(rng.integers(0, 300))
            idx = np.arange(480, dtype=np.float32)
            kb[pos:pos+480] += (rng.normal(0, 5000, 480) * np.exp(-idx / 45.) +
                                2200 * np.sin(2*np.pi*260*idx/16000.) * np.exp(-idx / 90.))
        kb_pcm = np.clip(kb, -32768, 32767).astype("<i2")
        for i in range(0, len(kb_pcm) - 320, 320):
            state = b.observe(1, i/16000., i/16000., kb_pcm[i:i+320].tobytes(), False, 150., True)
            self.assertEqual(state, "idle")
        self.assertEqual((b.pauses, b.cuts), (0, 0))

        # 2) Loud un-cancelled speaker echo (level ~20,000!) correlated with ref (fraction=0.18).
        t = 10.0
        for i in range(10):
            t += .02
            state = b.observe(2, t, t, tone_20ms(210, 20000, i*320), False, 150., True,
                              fraction=0.18, clean_rms=400., ref_active=True)
            self.assertEqual(state, "idle")
        self.assertEqual((b.pauses, b.cuts), (0, 0))

        # 3) High-frequency whistling tone (550 Hz, below 42-sample tap veto) alone never pauses
        # because no pitched human vocal-cord frame precedes it.
        for i in range(8):
            t += .02
            state = b.observe(3, t, t, tone_20ms(550, 4000, i*320), False, 150., True)
            self.assertEqual(state, "idle")
        self.assertEqual((b.pauses, b.cuts), (0, 0))

        # 4) Hard-clipped mic echo during playback (mic_clip=0.10, fraction=0.38 < 0.45) never pauses.
        for i in range(8):
            t += .02
            state = b.observe(4, t, t, tone_20ms(210, 12000, i*320), False, 150., True,
                              fraction=0.38, clean_rms=3000., ref_active=True, mic_clip=0.10)
            self.assertEqual(state, "idle")
        self.assertEqual((b.pauses, b.cuts), (0, 0))

    def test_max_pause_cap_prevents_deadlock_and_diagnostics_stay_sanitized(self):
        out = StringIO()
        with redirect_stdout(out):
            b = BargeController(enabled=True, vad=False)
            t = 1.0
            for i in range(4):
                t += .02
                b.observe(1, t, t + 5.0, tone_20ms(220, 3200, i*320), False, 150., True)
            self.assertTrue(b.is_paused(1))
            b.observe(1, t + b.MAX_PAUSE + .01, t + 5.0, bytes(640), False, 150., True)
            self.assertEqual(b.state, "idle")
            self.assertEqual(b.drain_events()[-1], ("resume", 1))
            b.close()
        text = out.getvalue()
        self.assertIn("CoNest assist", text)
        self.assertIn("pauses=1 resumes=1 cuts=0", text)


class IntegratedClientTests(unittest.TestCase):
    def setUp(self):
        self.ui = Assistant(link_factory=LocalLink, duplex_factory=Mock())
        self.addCleanup(self.ui.shutdown)
        self.ui.receive(dict(type="av.ready", replyCuts=True, replyPause=True))

    def event(self, kind, **fields):
        self.ui.receive(dict(type=kind, session="s", generation=0, **fields))

    def start(self, mode="audio", toggle_off=False):
        ui = self.ui
        ui.action(mode)
        self.assertTrue(ui.local_barge)
        if toggle_off:
            ui.action("local_barge")
            self.assertFalse(ui.local_barge)
        ui.duplex_factory.assert_not_called()
        with patch("main.Busy"):
            ui.action("allow")
        ui.link.outbox.get_nowait()
        self.event("session.started", mode=mode)
        self.event("listening")
        ui.audio.error = None
        ui.audio.level = 0
        ui.audio.speaker = []
        ui.audio.last_play = time.monotonic()
        ui.audio.barge = BargeController(enabled=ui.local_barge, vad=False)
        ui.audio.set_barge = ui.audio.barge.set_enabled
        ui.audio.set_barge(ui.local_barge)
        self.event("play.begin", turn=1)
        return ui

    def test_default_on_consent_toggle_and_live_toggle(self):
        ui = self.ui
        panel = Panel()
        ui.action("video")
        self.assertTrue(ui.local_barge)
        with patch("panel.font", return_value=ImageFont.load_default()):
            panel.render(ui)
        self.assertEqual(panel.hit(435, 117), "local_barge")
        ui.action("local_barge")
        self.assertFalse(ui.local_barge)
        ui.action("end")
        self.assertFalse(ui.local_barge)
        ui.action("tools")
        ui.action("photo")
        self.assertFalse(ui.local_barge)
        ui.action("local_barge")
        self.assertFalse(ui.local_barge)
        ui.action("end")

        # Start live audio (default ON), then toggle OFF and ON live without resetting session.
        ui = self.start("audio")
        with patch("panel.font", return_value=ImageFont.load_default()):
            panel.render(ui)
        self.assertEqual(panel.hit(320, 415), "assist_start")
        ui.action("assist_start")
        self.assertFalse(ui.local_barge)
        self.assertFalse(ui.audio.barge.enabled)
        ui.action("assist_start")
        self.assertTrue(ui.local_barge)
        self.assertTrue(ui.audio.barge.enabled)
        self.assertTrue(ui.link.outbox.empty())
        self.assertEqual(ui.link.generation, 0)

    def test_pause_resume_and_pause_cut_wire_protocol_and_panel_state(self):
        ui = self.start("audio")
        panel = Panel()
        # Simulate BargeController emitting pause -> client sends play.pause & keeps speaking state.
        ui.audio.barge.state = "paused"
        ui.audio.barge.paused_turn = 1
        ui.audio.barge.events.append(("pause", 1))
        ui.tick()
        self.assertEqual(ui.paused_turn, 1)
        self.assertEqual(ui.link.outbox.get_nowait(), ("s", 0, dict(type="play.pause", turn=1)))
        with patch("panel.font", return_value=ImageFont.load_default()):
            panel.render(ui)
        self.assertIsNone(panel.hit(320, 415))  # showing "正在听你插话", not toggle button

        # play.end while paused does not prematurely end speaking until resume/cut.
        self.event("play.end", turn=1)
        ui.audio.last_play = time.monotonic() - 1
        ui.tick()
        self.assertEqual(ui.state, "speaking")

        # False alarm resume -> client sends play.resume and completes smoothly.
        ui.audio.barge.state = "idle"
        ui.audio.barge.paused_turn = 0
        ui.audio.barge.events.append(("resume", 1))
        ui.tick()
        self.assertEqual(ui.paused_turn, 0)
        self.assertEqual(ui.link.outbox.get_nowait(), ("s", 0, dict(type="play.resume", turn=1)))
        self.assertEqual(ui.state, "listening")

        # Turn 2: pause -> confirmed cut -> flushes audio and sends play.cut(near_voice).
        self.event("play.begin", turn=2)
        ui.audio.barge.events.append(("pause", 2))
        ui.audio.barge.events.append(("cut", 2))
        ui.tick()
        self.assertEqual(ui.link.outbox.get_nowait(), ("s", 0, dict(type="play.pause", turn=2)))
        self.assertEqual(ui.link.outbox.get_nowait(),
                         ("s", 0, dict(type="play.cut", turn=2, reason="near_voice")))
        ui.audio.flush.assert_called_once()
        self.assertEqual(ui.state, "listening")
        self.assertEqual(ui.link.generation, 0)

    def test_server_superseded_cut_flushes_old_turn_and_starts_new_turn_immediately(self):
        ui = self.start("audio")
        ui.receive(bytes(1280))
        self.assertEqual(ui.audio.play.call_count, 1)
        # Gateway preempts stale turn 1 and immediately begins turn 2.
        self.event("play.cut", turn=1, reason="superseded")
        ui.audio.flush.assert_called_once()
        self.assertEqual(ui.state, "listening")
        self.assertEqual(ui.cut_turn, 1)
        self.event("play.begin", turn=2)
        ui.receive(bytes(1280))
        self.assertEqual(ui.audio.play.call_count, 2)
        self.assertEqual(ui.audio.reply_turn, 2)
        self.assertEqual(ui.state, "speaking")
        # Echo of an already-cut turn must not double-flush.
        self.event("play.cut", turn=1, reason="superseded")
        ui.audio.flush.assert_called_once()

    def test_gateway_without_reply_pause_skips_pause_resume_wire_messages(self):
        ui = Assistant(link_factory=LocalLink, duplex_factory=Mock())
        self.addCleanup(ui.shutdown)
        ui.receive(dict(type="av.ready", replyCuts=True))
        ui.action("audio")
        with patch("main.Busy"):
            ui.action("allow")
        ui.link.outbox.get_nowait()
        ui.receive(dict(type="session.started", mode="audio", session="s", generation=0))
        ui.receive(dict(type="listening", session="s", generation=0))
        ui.audio.error = None
        ui.audio.level = 0
        ui.audio.speaker = []
        ui.audio.last_play = time.monotonic()
        ui.audio.barge = BargeController(enabled=True, vad=False)
        ui.receive(dict(type="play.begin", turn=1, session="s", generation=0))
        ui.audio.barge.events.append(("pause", 1))
        ui.audio.barge.events.append(("resume", 1))
        ui.tick()
        self.assertTrue(ui.link.outbox.empty())

    def test_toggling_off_while_paused_sends_single_resume_and_unblocks(self):
        ui = self.start("audio")
        ui.audio.barge.state = "paused"
        ui.audio.barge.paused_turn = 1
        ui.audio.barge.events.append(("pause", 1))
        ui.tick()
        self.assertEqual(ui.link.outbox.get_nowait(), ("s", 0, dict(type="play.pause", turn=1)))
        ui.action("assist_start")
        self.assertFalse(ui.local_barge)
        self.assertEqual(ui.paused_turn, 0)
        self.assertEqual(ui.link.outbox.get_nowait(), ("s", 0, dict(type="play.resume", turn=1)))
        ui.tick()
        # No duplicate play.resume after draining BargeController's resume event.
        self.assertTrue(ui.link.outbox.empty())

    def test_vad_gate_rejects_unvoiced_energy_during_webrtc_pause_and_verify(self):
        class FakeVad:
            def __init__(self, speech):
                self.speech = speech
            def is_speech(self, frame, rate):
                return self.speech

        # Unvoiced burst (VAD=False) cannot pause even at high energy when WebRTC AEC is active.
        b = BargeController(enabled=True, vad=FakeVad(False))
        t = 1.0
        for i in range(6):
            t += .02
            self.assertEqual(b.observe(1, t, t, tone_20ms(220, 4000, i*320), False, 150., True), "idle")
        self.assertEqual(b.pauses, 0)

        # Voiced speech (VAD=True) pauses and confirms in silence.
        b.vad = FakeVad(True)
        for i in range(4):
            t += .02
            state = b.observe(1, t, t, tone_20ms(220, 2000, i*320), False, 150., True)
        self.assertEqual(state, "paused")
        # During silent verify, if VAD flips False (e.g. steady unvoiced noise), it resumes instead of cutting.
        b.vad = FakeVad(False)
        last_play = t
        while b.state == "paused":
            t += .02
            b.observe(1, t, last_play, tone_20ms(220, 2000, 0), False, 150., True)
        self.assertEqual(b.state, "idle")
        self.assertEqual((b.pauses, b.resumes, b.cuts), (1, 1, 0))


if __name__ == "__main__":
    unittest.main()
