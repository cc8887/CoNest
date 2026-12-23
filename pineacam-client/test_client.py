"""Run with python -m unittest discover -s pineacam-client. No board, key or network needed."""
import tempfile
import time
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
import numpy as np
from main import Assistant, SceneWatch
from PIL import Image, ImageFont
from panel import Panel
from media import Busy, Duplex, DuplexFilter, Echo, VoiceGate, residual_level
from speaker import DEFAULT_VOLUME, SILENT_PACKET, Speaker, gain
from transport import Link, configure


class LocalLink(Link):
    def connect(self):
        pass


class EchoTests(unittest.TestCase):
    def test_speex_reference_scaling_does_not_wrap_or_change_the_playback_samples(self):
        with patch("media.ct.CDLL") as loader:
            loader.return_value.speex_echo_state_init.return_value = 1
            echo = Echo()
            source = np.array([-30000, -2000, 0, 2000, 30000]*32, dtype="<i2")
            rendered = source.tobytes()
            echo.clean(bytes(320), rendered)
            sent = loader.return_value.speex_echo_cancellation.call_args.args[2]
            self.assertEqual(np.frombuffer(sent, "<i2")[:5].tolist(), [-32768, -6000, 0, 6000, 32767])
            self.assertEqual(rendered, source.tobytes())
            echo.close()

    def test_variable_lag_and_gain_do_not_hide_simultaneous_near_voice(self):
        rng = np.random.default_rng(208)
        far = rng.normal(0, 3600, 2560).astype("<i2")
        near = rng.normal(0, 960, 320)
        for i, gain in ((290, .15), (870, .31), (1850, .44)):
            echo = gain*far[i:i+320] + .075*far[i-225:i+95]
            self.assertLess(residual_level(echo.astype("<i2"), far), 200)
            self.assertGreater(residual_level((echo+near).astype("<i2"), far), 700)

    def test_amplified_and_compressed_echo_must_not_look_like_a_near_speaker(self):
        # Rendered amplitude can be much smaller than the amplified mic
        # even with the application volume held constant.
        t = np.arange(160*96)/16000
        far = (1700*np.sin(2*np.pi*(191*t+8*t*t))+
               650*np.sin(2*np.pi*383*t)).astype("<i2")
        delayed = np.pad(far.astype(float), (432,0))[:len(far)]
        for mix in (5*delayed, 6400*np.tanh(delayed/1050)):
            mic = mix.astype("<i2")
            gate = VoiceGate()
            for start in range(0, len(far), 160):
                part = mic[start:start+160].tobytes()
                self.assertFalse(gate.push(part, far[start:start+160].tobytes(), True, part))

    def test_voice_over_reference_still_triggers_and_votes_can_be_disarmed(self):
        rng = np.random.default_rng(735)
        ref = rng.normal(0, 600, 3200).astype("<i2")
        near = (4800*np.sin(2*np.pi*np.arange(3200)*236/16000)).astype("<i2")
        gate = VoiceGate()
        triggers = []
        for start in range(0, len(ref), 160):
            part = near[start:start+160].tobytes()
            triggers.append(gate.push(part, ref[start:start+160].tobytes(), True, part))
        self.assertTrue(any(triggers))
        history = list(gate.history)
        gate.reset_votes()
        self.assertEqual(history, list(gate.history))
        for _ in range(2):
            self.assertFalse(gate.push(part, bytes(320), True, part))

    def test_silence_is_stable_when_no_reference_is_available(self):
        self.assertEqual(residual_level(bytes(640), bytes(5120)), 0)


class PlaybackTests(unittest.TestCase):
    def test_gain_is_adjustable_with_no_clipping_steps_or_repeated_packet_fades(self):
        p = Speaker(duplex=True)
        constant = np.full(640, 20000, dtype="<i2").tobytes()
        warm = np.frombuffer(p.transform(constant), dtype="<i2")
        self.assertEqual(warm[0], 0)
        self.assertTrue(np.all(np.diff(warm) >= 0))
        level = round(20000 * gain(DEFAULT_VOLUME))
        self.assertGreater(level, 6*20000/50)
        self.assertTrue(np.all(np.frombuffer(p.transform(constant), dtype="<i2") == level))
        p.volume = 100
        loud = np.frombuffer(p.transform(constant), dtype="<i2")
        self.assertEqual((loud[0], loud[-1]), (level, 20000))
        self.assertLess(np.max(np.diff(loud)), 300)
        extremes = np.tile(np.array([-32768,32767],dtype="<i2"),320).tobytes()
        self.assertEqual(p.transform(extremes), extremes)
        fade = np.frombuffer(p.transform(SILENT_PACKET), dtype="<i2")
        self.assertEqual((fade[0], fade[-1]), (32767, 0))
        self.assertTrue(np.all(np.diff(fade)<=0))
        self.assertEqual(p.transform(SILENT_PACKET), SILENT_PACKET)
        p.volume = 0
        self.assertEqual(p.transform(constant), SILENT_PACKET)

    def test_short_writes_preserve_all_samples_and_reference(self):
        p = Speaker(duplex=True)
        p.proc = Mock()
        p.proc.stdin.write.side_effect = [100, None, 1180]
        with patch("speaker.select.select", return_value=([],[p.proc.stdin],[])):
            p.play(bytes([33])*1280)
        writes = [call.args[0] for call in p.proc.stdin.write.call_args_list]
        self.assertEqual(writes, [p.rendered, p.rendered[100:], p.rendered[100:]])

    def test_bounded_queue_keeps_fresh_audio_after_a_burst(self):
        audio = Duplex(lambda _: None)
        audio.running.set()
        for i in range(40):
            audio.play(bytes([i])*1280)
        self.assertEqual(len(audio.speaker), audio.MAX_BLOCKS)
        self.assertEqual(audio.dropped, 40-audio.MAX_BLOCKS)
        self.assertEqual((audio.speaker[0][0], audio.speaker[-1][0]), (40-audio.MAX_BLOCKS, 39))
        self.assertFalse(audio.error)
        audio.close()
        audio.play(bytes(1280))
        self.assertFalse(audio.speaker)

    def test_only_written_blocks_become_reference_and_flush_discards_old_queue(self):
        audio = Duplex(lambda _: None)
        audio.running.set()
        started = threading.Event()
        release = threading.Event()
        fresh = threading.Event()
        writes = []
        class Sink:
            underruns = 0

            def __init__(self, **kwargs):
                self.rendered = b""

            def reset(self):
                pass

            def play(self, block):
                writes.append(block[0])
                if len(writes) == 1:
                    started.set()
                    release.wait(1)
                    raise BufferError
                self.rendered = bytes([block[0]//2])*len(block)
                fresh.set()

        with patch("media.Speaker", Sink):
            audio.writer.start()
            try:
                audio.play(bytes([8])*1280)
                self.assertTrue(started.wait(1))
                audio.flush()
                audio.play(bytes([24])*1280)
                release.set()
                self.assertTrue(fresh.wait(1))
                with audio.lock:
                    self.assertFalse(audio.error)
                self.assertEqual([b for b in writes[1:] if b], [24])
                self.assertEqual(audio.dropped, 1)
                for _ in range(30):
                    if audio.references:
                        break
                    time.sleep(.002)
                self.assertEqual(audio.references[0][1], bytes([12])*320)
            finally:
                release.set()
                audio.close()
            self.assertFalse(audio.writer.is_alive())

    def test_real_write_reference_uses_the_attenuated_quantized_samples(self):
        p = Speaker(duplex=True)
        p.proc = Mock()
        p.proc.stdin.write.return_value = 320
        pcm = np.arange(-80,80,dtype="<i2").tobytes()
        p.play(pcm)
        self.assertEqual(p.rendered, p.proc.stdin.write.call_args.args[0])
        self.assertNotEqual(p.rendered, pcm)
        with patch("media.load_subband_echo", return_value=None), patch("media.Echo") as echo:
            echo.return_value.clean.return_value = bytes(320)
            dsp = DuplexFilter()
            for _ in range(4):
                packet, triggered = dsp.feed(bytes(320), p.rendered, True)
            self.assertEqual(packet, bytes(1280))
            self.assertFalse(triggered)
            ref = np.frombuffer(echo.return_value.clean.call_args.args[1], dtype="<i2")
            self.assertTrue(np.array_equal(ref, np.frombuffer(p.rendered,dtype="<i2")))

    def test_mute_releases_gain_and_independent_speech_survives_playback(self):
        gate = VoiceGate()
        mic = np.rint(4600*np.sin(np.arange(160)*2*np.pi*200/16000)).astype("<i2").tobytes()
        for _ in range(4):
            gate.push(mic, bytes(320), True)
        self.assertEqual(gate.output, mic+mic)
        far = np.rint(7000*np.sin(np.arange(160)*2*np.pi*900/16000)).astype("<i2").tobytes()
        for _ in range(8):
            gate.push(mic, far, True)
        # Two independent tones. The old fixed .32 ceiling also attenuated
        # a nearby speaker when the echo filters left the mic intact.
        self.assertGreater(gate.gain, .65)
        self.assertLessEqual(gate.gain, .80)
        self.assertGreater(np.std(np.frombuffer(gate.output, dtype="<i2")), 2000)
        for _ in range(28):
            gate.push(mic, bytes(320), True)
        self.assertEqual(gate.gain, 1.)

    def test_dominant_echo_does_not_inherit_high_gain_from_a_correction(self):
        gate = VoiceGate()
        rng = np.random.default_rng(211)
        near = np.rint(4400*np.sin(np.arange(160)*2*np.pi*210/16000)).astype("<i2").tobytes()
        for _ in range(14):
            far = rng.normal(0, 4200, 160).astype("<i2").tobytes()
            gate.push(near, far, True, filtered=near)
        self.assertGreater(gate.gain, .65)
        # The same speech votes are still in memory, but both echo estimates
        # must be checked again on this frame before raising the microphone.
        for _ in range(2):
            far = rng.normal(0, 4200, 160).astype("<i2").tobytes()
            gate.push(far, far, True, filtered=far)
        self.assertLessEqual(gate.gain, .22)
        self.assertEqual(len(gate.output), 640)

    def test_weak_speex_output_cannot_open_the_gain_on_raw_voice_evidence(self):
        gate = VoiceGate()
        rng = np.random.default_rng(197)
        mic = np.rint(4400*np.sin(np.arange(160)*2*np.pi*200/16000)).astype("<i2").tobytes()
        for _ in range(18):
            far = rng.normal(0, 3100, 160).astype("<i2").tobytes()
            gate.push(mic, far, True, filtered=bytes(320))
        self.assertLessEqual(gate.gain, .22)
        self.assertEqual(gate.output, bytes(640))

    def test_short_and_long_echo_are_attenuated_without_triggering(self):
        rng = np.random.default_rng(5061)
        far = np.clip(rng.normal(0,6100,160*90), -30000, 30000).astype("<i2")
        for delay in (432, 2880):
            echo = np.concatenate([np.zeros(delay),far[:-delay]*.28]).astype("<i2")
            gate = VoiceGate()
            result = bytearray()
            for i in range(0,len(far),160):
                self.assertFalse(gate.push(echo[i:i+160].tobytes(), far[i:i+160].tobytes(), True))
                result.extend(gate.output)
            self.assertEqual(len(result), len(echo)*2)
            self.assertLess(np.std(np.frombuffer(result,dtype="<i2")), np.std(echo)*.18)

    def test_duplex_pause_writes_silence_and_resumes_exact_queued_packet(self):
        audio = Duplex(lambda _: None)
        audio.running.set()
        audio.in_reply = True
        audio.reply_turn = 1
        written = []
        done = threading.Event()
        class Sink:
            underruns = 0
            volume = DEFAULT_VOLUME
            def __init__(self, **kwargs):
                self.rendered = b""
            def reset(self):
                pass
            def play(self, block):
                self.rendered = block
                written.append(block[0])
                if block[0] == 3:
                    done.set()

        with patch("media.Speaker", Sink):
            audio.barge.state = "paused"
            audio.barge.paused_turn = 1
            audio.barge.turn = 1
            audio.play(bytes([1])*1280)
            audio.play(bytes([2])*1280)
            audio.play(bytes([3])*1280)
            audio.writer.start()
            try:
                time.sleep(.09)
                # While paused, only silence is clocked; queued packets remain intact.
                self.assertTrue(written and all(v == 0 for v in written))
                self.assertEqual([b[0] for b in audio.speaker], [1, 2, 3])
                self.assertEqual(audio.gaps, 0)
                # Resume: exact packets 1, 2, 3 play in order with zero loss.
                audio.barge.reset_turn()
                self.assertTrue(done.wait(1.5))
                self.assertEqual([v for v in written if v != 0], [1, 2, 3])
            finally:
                audio.close()

    def test_webrtc_filter_keeps_full_speech_onset_without_ducking_or_speex_clipping(self):
        calls = []
        class FakeWebRtc:
            name = "webrtc"
            def clean(self, mic, speaker):
                calls.append((mic, speaker))
                return mic
            def close(self):
                pass
        dsp = DuplexFilter(echo=FakeWebRtc())
        self.assertEqual(dsp.aec_backend, "webrtc")
        near = np.rint(3000 * np.sin(np.arange(160) * 2 * np.pi * 220 / 16000)).astype("<i2").tobytes()
        far = np.rint(5000 * np.sin(np.arange(160) * 2 * np.pi * 880 / 16000)).astype("<i2").tobytes()
        out = bytearray()
        for _ in range(8):
            pkt, _ = dsp.feed(near, far, playing=True, duck=True, paused=False)
            if pkt:
                out.extend(pkt)
        self.assertEqual(len(calls), 8)
        # First packet preserves full voice amplitude (not crushed to 0.10-0.22).
        self.assertEqual(dsp.gate.gain, 1.)
        self.assertGreater(np.std(np.frombuffer(bytes(out), "<i2")), 1800)


class ClientTests(unittest.TestCase):
    def setUp(self):
        self.app = Assistant(link_factory=LocalLink)
        self.addCleanup(self.app.shutdown)
        self.app.receive({"type": "av.ready"})

    def start(self, mode="video"):
        ui = self.app
        ui.camera_factory = Mock()
        ui.duplex_factory = Mock()
        ui.duplex_factory.return_value.error = None
        ui.duplex_factory.return_value.packets = 0
        ui.camera_factory.return_value.read.return_value = None
        with patch("main.Busy"):
            ui.action(mode)
            ui.action("allow")
            ui.action("allow")
        self.assertEqual(ui.link.outbox.get_nowait()[2], {"type": "session.start", "mode": mode})
        self.assertTrue(ui.link.outbox.empty())
        self.assertFalse(ui.audio or ui.cam)
        ui.receive(dict(type="session.started", mode=mode, session="s", generation=0))
        self.assertFalse(ui.audio or ui.cam)
        ui.receive(dict(type="listening", session="s", generation=0))
        ui.audio.start.assert_called_once()
        self.assertEqual(ui.state, "listening")
        return ui

    def test_waits_for_play_end_across_silent_gaps_even_with_legacy_actions(self):
        self.app.reply_cuts = True
        ui = self.start("audio")
        ui.audio.last_play = time.monotonic()-1
        ui.audio.speaker = []
        ui.duplex_factory.assert_called_once_with(ui.link.send)
        ui.receive(dict(type="play.begin", turn=1, session="s", generation=0))
        for _ in range(8):
            ui.action("barge")
            ui.action("near_voice")
            ui.tick()
            ui.receive(bytes(1280))
            self.assertEqual(ui.state, "speaking")
        self.assertEqual(ui.audio.play.call_count, 8)
        self.assertTrue(ui.link.outbox.empty())
        ui.audio.flush.assert_not_called()
        ui.receive(dict(type="play.end", turn=1, session="s", generation=0))
        ui.tick()
        self.assertEqual(ui.state, "listening")

    def test_in_call_volume_targets_do_not_overlap_stop_or_end(self):
        for mode in ("video", "audio"):
            ui = self.start(mode)
            panel = Panel()
            self.assertEqual(ui.audio.volume, DEFAULT_VOLUME)
            with patch("panel.font", return_value=ImageFont.load_default()):
                panel.render(ui, Image.new("RGB",(368,276)) if mode=="video" else None)
            for op, x, expected in (("louder",366,100), ("quieter",213,0)):
                self.assertEqual(panel.hit(x, 35), op)
                for _ in range(15):
                    ui.action(op)
                self.assertEqual((ui.volume,ui.audio.volume), (expected,expected))
            self.assertEqual(panel.hit(500,415),"end")
            self.assertEqual(panel.hit(110,415),"interrupt")
            self.assertIsNone(panel.hit(320,415))
            self.assertNotIn("barge", [action for _, action in panel.targets])
            self.assertTrue(ui.link.outbox.empty())
            for _ in range(DEFAULT_VOLUME//10):
                ui.action("louder")
            ui.action("end")
            ui.retry()
            ui.receive({"type":"av.ready"})

    def test_manual_stop_keeps_the_mic_clock_and_stops_only_its_own_reply(self):
        self.app.reply_cuts = True
        ui = self.start()
        ui.audio.speaker = []
        ui.audio.last_play = time.monotonic()
        ui.duplex_factory.assert_called_once_with(ui.link.send)
        ui.audio.packets = 83
        ui.receive(dict(type="play.begin", turn=2, session="s", generation=0))
        ui.receive(bytes(1280))
        self.assertTrue(ui.audio.in_reply)
        ui.action("interrupt")
        ui.tick()
        self.assertFalse(ui.audio.in_reply)
        self.assertEqual(ui.state, "listening")
        self.assertTrue(ui.cam and ui.audio)
        self.assertEqual((ui.origin, ui.link.generation, ui.audio.packets), (0, 0, 83))
        self.assertEqual(ui.link.outbox.get_nowait(),
                         ("s", 0, {"type": "play.cut", "turn": 2, "reason": "manual"}))
        ui.action("interrupt")
        ui.audio.flush.assert_called_once()
        ui.receive(bytes(1280))
        ui.receive(dict(type="play.begin", turn=2, session="s", generation=0))
        ui.receive(bytes(1280))
        self.assertEqual(ui.audio.play.call_count, 1)
        ui.receive(dict(type="play.begin", turn=3, session="s", generation=0))
        ui.receive(bytes(1280))
        self.assertEqual(ui.audio.play.call_count, 2)
        ui.receive(dict(type="play.end", turn=2, session="s", generation=0))
        self.assertTrue(ui.audio.in_reply)
        ui.receive(dict(type="play.end", turn=3, session="s", generation=0))
        self.assertFalse(ui.audio.in_reply)
        ui.action("interrupt")
        self.assertEqual(ui.link.outbox.get_nowait(),
                         ("s", 0, {"type": "play.cut", "turn": 3, "reason": "manual"}))
        ui.action("end")
        self.assertFalse(ui.audio or ui.cam)

    def test_30_video_replies_never_cut_even_with_continuous_speech_candidates(self):
        self.app.reply_cuts = True
        ui = self.start("video")
        ui.audio.speaker = []
        ui.audio.last_play = time.monotonic()-1
        ui.cam.read.return_value = True
        ui.picture = lambda _: Image.new("RGB", (368, 276))
        ui.link.frame = Mock()
        ui.cam.video_jpeg.return_value = b"test"
        for turn in range(1, 31):
            ui.receive(dict(type="play.begin", turn=turn, session="s", generation=0))
            for i in range(25):
                ui.audio.packets = (turn-1)*25+i+1
                ui.audio.candidate_frames = ui.audio.packets
                ui.receive(bytes(1280))
                ui.tick()
                self.assertEqual(ui.state, "speaking")
            ui.receive(dict(type="play.end", turn=turn, session="s", generation=0))
            ui.tick()
            self.assertEqual(ui.state, "listening")
        self.assertEqual(ui.audio.play.call_count, 750)
        self.assertEqual(ui.link.frame.call_count, 30)
        self.assertEqual((ui.turn, ui.cut_turn, ui.link.generation), (30, 0, 0))
        self.assertTrue(ui.link.outbox.empty())
        ui.audio.flush.assert_not_called()

    def test_low_bandwidth_stream_keeps_full_size_for_label_review(self):
        self.app.reply_cuts = True
        ui = self.start()
        ui.cam.read.return_value = True
        ui.picture = lambda _: Image.new("RGB", (368, 276))
        ui.link.frame = Mock()
        ui.audio.packets = 17
        ui.cam.video_jpeg.return_value = b"small"
        ui.cam.jpeg.return_value = b"large"
        ui.tick()
        ui.link.frame.assert_called_once_with(b"small", 17*640)
        ui.action("inspect")
        ui.receive(dict(type="capture.ready", session="s", generation=0, capture="label"))
        ui.audio.packets = 42
        ui.tick()
        ui.link.frame.assert_called_with(b"large", 42*640, "label")

    def test_legacy_gateway_cannot_reactivate_voice_stops(self):
        ui = self.start("audio")
        ui.camera_factory.assert_not_called()
        ui.duplex_factory.assert_called_once_with(ui.link.send)
        ui.receive(dict(type="play.begin", session="s", generation=0))
        ui.action("barge")
        ui.action("near_voice")
        ui.receive(bytes(1280))
        ui.tick()
        ui.audio.flush.assert_not_called()
        ui.audio.play.assert_called_once()
        self.assertTrue(ui.link.outbox.empty())
        self.assertEqual(ui.link.generation, 0)

    def test_video_uses_live_factories_and_per_call_consent(self):
        ui = self.start()
        ui.camera_factory.assert_called_once_with()
        prev = ui.link
        ui.action("end")
        ui.retry()
        ui.receive({"type": "av.ready"})
        ui.action("allow")
        ui.receive(dict(type="session.started", mode="video", session="s", generation=0))
        ui.receive(dict(type="listening", session="s", generation=0))
        self.assertTrue(ui.ready and prev.closed.is_set() and ui.link.outbox.empty())
        self.assertFalse(ui.audio or ui.cam or ui.link.session)

    def test_disconnect_while_asking_cancels_consent(self):
        ui = self.app
        ui.action("video")
        ui.link.close("offline")
        ui.action("allow")
        ui.tick()
        self.assertEqual(ui.page, "home")
        self.assertFalse(ui.cam or ui.audio or ui.busy)
        self.assertTrue(ui.link.outbox.empty())

    def test_hangup_timeout_and_link_loss_erase_all_queues(self):
        for method in ("end", "timeout", "disconnect"):
            ui = self.start()
            cam, audio = ui.cam, ui.audio
            ui.link.send(bytes(1280))
            ui.link.frame(b"photo", 640)
            ui.link.events.put_nowait(bytes(1280))
            if method == "disconnect":
                ui.link.close("offline")
            elif method == "timeout":
                ui.expire = 0
            else:
                ui.action("end")
            ui.tick()
            self.assertEqual(ui.page, "home")
            cam.close.assert_called_once()
            audio.close.assert_called_once()
            self.assertTrue(ui.link.closed.is_set())
            self.assertTrue(all(q.empty() for q in (ui.link.outbox, ui.link.images, ui.link.events)))
            ui.retry()
            ui.receive({"type": "av.ready"})

    def test_never_opens_sensors_on_unrequested_or_wrong_session(self):
        ui = self.app
        with patch("main.Busy"):
            ui.action("video")
            ui.action("allow")
        ui.receive({"type": "listening", "generation": 0})
        ui.receive(dict(type="session.started", mode="audio", session="s", generation=0))
        ui.receive(dict(type="listening", session="s", generation=0))
        self.assertFalse(ui.audio or ui.cam)
        self.assertEqual(ui.state, "protocol")

    def test_camera_error_cannot_leave_busy_or_audio_behind(self):
        ui = self.start()
        busy = ui.busy
        ui.cam.close.side_effect = RuntimeError
        with self.assertRaises(RuntimeError):
            ui.action("end")
        busy.__exit__.assert_called_once()
        self.assertFalse(ui.audio or ui.cam)
        self.assertTrue(ui.link.closed.is_set())

    def test_home_and_confirmation_buttons_cannot_bypass_consent(self):
        ui, panel = self.app, Panel()
        with patch("panel.font", return_value=ImageFont.load_default()):
            panel.render(ui)
            self.assertEqual({op for _, op in panel.targets}, {"video", "audio", "tools", "exit"})
            for x, mode in ((100, "video"), (470, "audio")):
                ui.action(panel.hit(x, 247))
                self.assertEqual((ui.page, ui.mode), ("consent", mode))
                panel.render(ui)
                self.assertEqual(set(op for _, op in panel.targets), {"allow", "end"})
                self.assertEqual(panel.hit(375, 412), "allow")
                self.assertIsNone(panel.hit(x, 247))
                self.assertFalse(ui.audio or ui.cam)
                self.assertTrue(ui.link.outbox.empty())
                ui.action(panel.hit(100, 411))
                panel.render(ui)
                self.assertEqual(ui.page, "home")

    def test_timer_overlay_always_leaves_hangup_available(self):
        ui, panel = self.start(), Panel()
        ui.alarm = True
        with patch("panel.font", return_value=ImageFont.load_default()):
            panel.render(ui, Image.new("RGB", (368, 276)))
        self.assertEqual(panel.hit(500, 414), "end")
        ui.action(panel.hit(500, 414))
        self.assertFalse(ui.audio or ui.cam or ui.link.session)

    def test_photo_requires_a_second_touch_and_never_arms_a_recorder(self):
        ui = self.app
        ui.camera_factory, ui.duplex_factory = Mock(), Mock()
        ui.action("tools")
        ui.action("photo")
        self.assertEqual(ui.page, "consent")
        with patch("main.Busy"):
            ui.action("allow")
        ui.link.outbox.get_nowait()
        ui.receive(dict(type="session.started", mode="photo", session="p", generation=0))
        ui.receive(dict(type="listening", session="p", generation=0))
        ui.camera_factory.assert_called_once_with(1280, 960)
        ui.duplex_factory.assert_not_called()
        self.assertTrue(ui.link.images.empty() and ui.link.outbox.empty())
        ui.action("snap")
        self.assertEqual(ui.link.outbox.get_nowait(), ("p", 0, {"type": "capture.request"}))

    def test_consent_before_cloud(self):
        ui = self.app
        ui.action("video")
        self.assertEqual(ui.page, "consent")
        self.assertTrue(ui.link.outbox.empty())
        self.assertIsNone(ui.cam)
        self.assertIsNone(ui.audio)
        ui.action("end")
        self.assertTrue(ui.link.outbox.empty())

    def test_interrupt_discards_previous_audio_and_ignores_double_tap(self):
        ui = self.app
        ui.mode, ui.page = "video", "live"
        ui.audio = Mock(packets=52)
        ui.link.session = "test"
        ui.playing = True
        ui.action("interrupt")
        self.assertFalse(ui.playing)
        ui.action("interrupt")
        ui.audio.flush.assert_called_once()
        self.assertEqual(ui.link.outbox.get_nowait(), ("test", 1, {"type": "interrupt"}))
        for _ in range(3):
            ui.receive(bytes(1280))
        ui.receive({"type": "play.begin", "session": "test", "generation": 0})
        ui.receive(bytes(1280))
        ui.audio.play.assert_not_called()
        ui.receive({"type": "play.begin", "session": "test", "generation": 1})
        ui.receive(bytes(1280))
        ui.audio.play.assert_called_once()

    def test_absolute_camera_schedule_does_not_drift(self):
        ui = self.app
        ui.mode, ui.page, ui.expire = "video", "live", float("inf")
        ui.audio = Mock(error=None, level=0)
        ui.cam = Mock()
        ui.cam.read.return_value = True
        ui.picture = lambda _: None
        ui.link.frame = Mock()
        # Sampling the camera every three packet ticks regularly skips the target tick.
        for n in range(0, 25*900, 3):
            ui.audio.packets = n
            ui.tick()
        sent = [call.args[1]//640 for call in ui.link.frame.call_args_list]
        self.assertEqual(len(sent), 900)
        self.assertEqual([n//25 for n in sent], list(range(900)))
        self.assertTrue(all(17 <= n%25 <= 19 for n in sent))

    def test_local_stop_drops_pending_and_prevents_reconnect_capture(self):
        ui = self.app
        ui.page, ui.mode, ui.link.session = "live", "video", "current"
        ui.cam, ui.audio = Mock(), Mock()
        cam, audio = ui.cam, ui.audio
        ui.action("end")
        self.assertTrue(ui.link.closed.is_set())
        self.assertIsNone(ui.link.session)
        cam.close.assert_called_once()
        audio.close.assert_called_once()
        ui.link.send(bytes(1280))
        self.assertTrue(ui.link.outbox.empty())
        ui.retry()
        self.assertEqual(ui.page, "home")
        self.assertFalse(ui.audio or ui.cam or ui.link.session)

    def test_ota_marker_exclusive_and_clean(self):
        with tempfile.TemporaryDirectory() as tmp:
            flag = Path(tmp) / "busy"
            with Busy(flag):
                with self.assertRaises(FileExistsError):
                    with Busy(flag):
                        self.fail()
                flag.write_text("other")
            self.assertEqual(flag.read_text(), "other")
            flag.unlink()
            with self.assertRaises(RuntimeError):
                with Busy(flag):
                    raise RuntimeError()
            self.assertFalse(flag.exists())

    def test_motion_invalidates_an_inflight_review_and_old_result(self):
        ui = self.app
        ui.mode, ui.page, ui.expire, ui.link.session = "video", "live", float("inf"), "cam"
        ui.audio = Mock(error=None, level=0, packets=17)
        ui.cam = Mock()
        ui.cam.read.return_value = True
        ui.cam.jpeg.return_value = b"current"
        ui.link.frame = Mock()
        ui.preview = Image.new("RGB", (368,276), "white")
        ui.picture = lambda _: ui.preview
        ui.action("inspect")
        self.assertEqual(ui.link.outbox.get_nowait()[2]["type"], "capture.request")
        ui.receive(dict(type="capture.ready", session="cam", generation=0, capture="first"))
        ui.tick()
        ui.link.frame.assert_called_once_with(b"current", 17*640, "first")
        ui.picture = lambda _: Image.new("RGB", (368,276), "red")
        ui.last_picture = 0
        ui.tick()
        self.assertEqual(ui.link.outbox.get_nowait()[2]["type"], "capture.cancel")
        ui.receive(dict(type="label", session="cam", generation=0, capture="first", text="旧商品  2816"))
        self.assertFalse(ui.result)
        self.assertEqual(ui.page, "live")

    def test_auto_waits_for_stability_and_never_reuses_a_checked_scene(self):
        watch = SceneWatch()
        old = Image.new("RGB", (368,276), "white")
        self.assertEqual(watch.update(old, 1), (True, False))
        self.assertEqual(watch.update(old, 1.9), (False, False))
        self.assertEqual(watch.update(old, 2.2), (False, True))
        watch.checked = True
        self.assertEqual(watch.update(old, 3.5), (False, False))
        self.assertEqual(watch.update(Image.new("RGB", (368,276), "black"), 4), (True, False))

    def test_manual_stop_when_listening_never_resets_a_video_session(self):
        self.app.reply_cuts = True
        ui = self.start("video")
        ui.action("interrupt")
        self.assertTrue(ui.link.outbox.empty())
        ui.audio.flush.assert_not_called()
        self.assertTrue(ui.audio and ui.cam)
        self.assertEqual((ui.link.session, ui.link.generation), ("s", 0))

    def test_plaintext_network_disallowed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "gateway.json").write_text('{"url":"ws://127.0.0.1/lan/ws"}')
            with self.assertRaises(ValueError):
                configure(root)

    def test_late_snapshot_ignored(self):
        ui = self.app
        ui.mode, ui.page, ui.link.session, ui.capture = "photo", "live", "s", "new"
        ui.receive({"type": "label", "session": "s", "generation": 0, "capture": "old", "text": "wrong"})
        self.assertEqual(ui.result, "")
        ui.receive({"type": "label", "session": "s", "generation": 0, "capture": "new", "text": "current"})
        self.assertEqual(ui.result, "current")

    def test_tools_page_switches_to_stock_or_conest_o5_harness_without_opening_sensors(self):
        ui = self.app
        ui.has_o5_stock = ui.has_o5_conest = True
        ui.receive({"type": "av.ready", "version": 1, "replyCuts": True})
        panel = Panel()
        ui.action("tools")
        with patch("panel.font", return_value=ImageFont.load_default()):
            panel.render(ui)
        self.assertEqual(panel.hit(160, 300), "launch_o5_stock")
        self.assertEqual(panel.hit(470, 300), "launch_o5_conest")
        self.assertEqual(panel.hit(160, 120), "local")
        self.assertEqual(panel.hit(470, 120), "timer")
        self.assertEqual(panel.hit(320, 200), "photo")
        self.assertEqual(panel.hit(320, 420), "end")

        ui.action("launch_o5_stock")
        self.assertFalse(ui.running)
        self.assertEqual(ui.switch_target, "map_omni_cam2")
        self.assertIsNone(ui.audio)
        self.assertIsNone(ui.cam)
        self.assertIsNone(ui.busy)

        ui2 = Assistant(ui.link_factory, ui.camera_factory, ui.duplex_factory,
                        o5_apps={"stock": False, "conest": True})
        ui2.action("tools")
        ui2.action("launch_o5_stock")
        self.assertTrue(ui2.running)
        self.assertEqual(ui2.switch_target, "")
        ui2.action("launch_o5_conest")
        self.assertFalse(ui2.running)
        self.assertEqual(ui2.switch_target, "conest_o5")


if __name__ == "__main__":
    unittest.main()
