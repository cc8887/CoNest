"""Exercise actual duplex workers and local recognition on digital signals only."""
from collections import Counter
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import argparse
import json
import sys
import time
import wave

import numpy as np
from PIL import Image
from barge import START_TIMEOUT
from main import Assistant
from speaker import Speaker, SILENT_PACKET
from test_client import LocalLink

ROOT = Path(__file__).parent
BUSY = Path("/maixapp/modelbest/run/busy")
REQUESTS = ("switch_language", "translate_poem", "change_question", "pause_request", "other_request")
CONTROLS = ("echo", "backchannel", "tap", "cutlery", "ack", "fan", "cooking", "tidy", "echo_request", "impulse")
CLOCK = time.monotonic


def load(name, directory="fixtures"):
    with wave.open(str(ROOT / directory / (name+".wav"))) as f:
        assert (f.getframerate(), f.getsampwidth(), f.getnchannels()) == (16000, 2, 1)
        return np.frombuffer(f.readframes(f.getnframes()), "<i2").astype(np.float32)


class Loop:
    """Feed the exact post-gain DAC samples back with a delayed nonlinear impulse response."""
    def __init__(self):
        self.due = self.origin = 0.
        self.pos = self.dac = self.frames = self.packets = 0
        self.played = []
        self.cuts = []
        self.soft = []
        self.far = np.zeros(16000*10, np.float32)
        self.near = np.zeros_like(self.far)
        self.taps = ()
        self.out = bytearray()

    def sample_rate(self):
        self.due = CLOCK()
        return 16000

    def record(self):
        if CLOCK() < self.due:
            return b""
        self.due += .010
        i = self.pos % len(self.far)
        self.pos += 160
        far = self.far[i:i+160].copy()
        self.far[i:i+160] = 0
        x = self.near[i:i+160]+7200*np.tanh(far*2.4/7200)
        self.near[i:i+160] = 0
        return np.clip(x, -32768, 32767).astype("<i2").tobytes()

    def reset(self, _):
        pass

    def add(self, buf, pos, x):
        start = pos % len(buf)
        n = min(len(x), len(buf)-start)
        buf[start:start+n] += x[:n]
        if n < len(x):
            buf[:len(x)-n] += x[n:]

    def render(self, raw, data, volume):
        self.dac = max(self.dac, self.pos)
        if raw != SILENT_PACKET:
            self.played.append(raw)
            if volume < 40:
                self.soft.append(self.dac)
        x = np.frombuffer(data, "<i2").astype(np.float32)
        for delay, scale in self.taps:
            self.add(self.far, self.dac+delay, scale*x)
        self.dac += 640

    def prepare(self, name, idx):
        rng = np.random.default_rng(4093+idx)
        gain = (.45, .7, .22, .55, .32)[(idx//2+idx//10) % 5]
        delay = (27, 46, 16, 75, 35)[(idx+idx//10) % 5]
        paths = [(0, 1), (4, .54), (9, -.43), (16, .28), (24, -.26),
                 (35, .22), (52, .17), (75, -.12)]
        self.taps = [((delay+ms)*16, v) for ms, v in (paths if idx % 3 else paths[:2])]
        far = load("switch_language" if name == "echo_request" else "poem_far")
        if name in REQUESTS or name in ("backchannel", "ack"):
            inp = load(name)*gain
        elif name == "impulse":
            inp = rng.normal(0, 4600, 1100)
        elif name in ("echo", "echo_request"):
            inp = np.zeros(16000)
        else:
            data = load(name, "noise")
            inp = np.resize(data, 36000)
            inp *= 1500/max(1., np.std(inp))
        offset = 12800 + (idx//10 % 5)*1920
        samples = max(16000*3, offset+len(inp)+1600)
        speech = np.zeros(samples, np.float32)
        speech[offset:offset+len(inp)] = inp
        pcm = np.resize(far, samples).astype("<i2").tobytes()
        blocks = [pcm[i:i+1280] for i in range(0, len(pcm)-1279, 1280)]
        self.played.clear()
        self.soft.clear()
        self.out.clear()
        self.origin = self.pos
        self.add(self.near, self.origin, speech+rng.normal(0., 65., samples))
        first = np.flatnonzero(np.abs(inp) >= 150)
        return blocks, self.origin+offset+(int(first[0]) if len(first) else 0), gain


def run(turns):
    loop = Loop()
    image = Image.new("RGB", (416, 312), (62, 88, 112))
    class DigitalSpeaker(Speaker):
        def play(self, raw):
            self.rendered = self.transform(raw)
            loop.render(raw, self.rendered, self.volume)

        def reset(self):
            super().reset()
            loop.dac = loop.pos

    class DigitalLink(LocalLink):
        def send(self, value):
            if isinstance(value, bytes):
                assert len(value) == 1280
                loop.out.extend(value)
                loop.packets += 1
            elif value["type"] == "play.cut":
                assert value["reason"] == "near_voice"
                loop.cuts.append((value["turn"], loop.pos))
            else:
                assert value["type"] == "session.start"

        def frame(self, jpeg, sample, capture=""):
            assert jpeg == b"sim" and sample == 640*(loop.frames*25+17)
            loop.frames += 1

    frames = SimpleNamespace(read=lambda: image, video_jpeg=lambda: b"sim", close=lambda: None)
    fake = SimpleNamespace(audio=SimpleNamespace(Recorder=lambda **kw: loop))
    with patch.dict(sys.modules, {"maix": fake}), patch("media.Speaker", DigitalSpeaker), patch("main.Busy"):
        ui = Assistant(link_factory=DigitalLink, camera_factory=lambda: frames)
        ui.picture = lambda _: image
        def event(kind, **fields):
            ui.receive(dict(type=kind, session="s", generation=0, **fields))

        def until(due):
            while CLOCK() < due:
                ui.tick()
                assert ui.audio and not ui.audio.error
                time.sleep(.004)

        try:
            assert not BUSY.exists()
            ui.receive(dict(type="av.ready", replyCuts=True))
            ui.action("video")
            ui.action("local_barge")
            ui.action("allow")
            event("session.started", mode="video")
            event("listening")
            a = ui.audio
            b = a.barge
            start = CLOCK()
            while b.status in ("warming", "recovering") and CLOCK()-start < START_TIMEOUT+2:
                until(CLOCK()+.04)
            assert b.status == "ready", b.status
            assert b.attempts == 1
            worker = b.proc
            print("ready_s", round(CLOCK()-start, 2), flush=True)
            counts = Counter()
            for idx in range(turns):
                assert not BUSY.exists()
                turn = idx+1
                positive = idx % 2 == 0
                name = REQUESTS[idx//2 % len(REQUESTS)] if positive else CONTROLS[idx//2 % len(CONTROLS)]
                before = len(loop.cuts)
                blocks, onset, gain = loop.prepare(name, idx)
                origin = CLOCK()
                event("play.begin", turn=turn)
                for j, block in enumerate(blocks):
                    until(origin+max(j-3, 0)*.04)
                    ui.receive(block)
                until(origin+len(blocks)*.04)
                event("play.end", turn=turn)
                until(origin+len(blocks)*.04+.36)
                assert ui.link.generation == 0 and ui.state == "listening"
                assert b.status == "ready" and abs(loop.packets-a.packets) <= 1
                assert b.proc is worker and worker.poll() is None and not b.restarts
                cuts = loop.cuts[before:]
                assert len(cuts) <= 1 and all(t == turn for t, _ in cuts)
                if not cuts:
                    assert loop.played == [x for x in blocks if x != SILENT_PACKET], (turn, len(loop.played))
                decision = round((cuts[0][1]-onset)/16) if cuts else None
                counts[("hit" if cuts and decision >= 0 else "miss") if positive else
                       ("false_cut" if cuts else "control")] += 1
                print(json.dumps(dict(turn=turn, case=name, gain=gain,
                                      duck_ms=round((loop.soft[0]-onset)/16) if loop.soft else None,
                                      cut_ms=decision, soft_ms=len(loop.soft)*40,
                                      dropped=a.dropped, skipped=b.skipped, expired=b.expired)), flush=True)
            print("result", dict(counts), "video", loop.frames, "uploads", loop.packets,
                  "elapsed", round(CLOCK()-start, 2), flush=True)
            assert not counts["false_cut"] and a.dropped == 0 and not b.skipped and not b.expired
            assert b.beats > 0 and b.health[0] and CLOCK()-b.last_beat < 3
            if turns >= 10:
                assert counts["hit"] > 0 and b.health[3] > 0
        finally:
            ui.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--turns", type=int, default=50)
    run(parser.parse_args().turns)
