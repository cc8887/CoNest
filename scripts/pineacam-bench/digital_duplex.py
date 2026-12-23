"""Run only with a synthetic fixture set and an isolated loopback TLS test gateway.
The simulated app has no camera, ADC, DAC, touch panel, or real device identity.
"""
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import json
import sys
import threading
import time
import wave
import numpy as np
from PIL import Image
from maix import image
from main import Assistant
from media import Camera, Duplex
from panel import Panel
from speaker import Speaker
from transport import Link, configure

ROOT = Path(__file__).resolve().parent
STATE = ROOT/"state"
FIXTURES = ROOT/"fixtures"
NOW = time.monotonic
PROMPTS = (("a-front-640", "ask_long"), ("b-front-640", "ask2"),
           ("carrot", "scene"), ("pan", "action"))


def event(name, **fields):
    print(json.dumps(dict(event=name, **fields)), flush=True)


class Loop:
    """Fixed 10 ms input clock and a delayed, attenuated copy of played samples."""
    def __init__(self):
        self.guard = threading.RLock()
        self.samples = np.zeros(16000*94, dtype=np.int32)
        self.pos = self.index = self.first = self.last = self.dac = 0
        self.deadline = self.origin = NOW()
        self.prompt(0)

    def prompt(self, index):
        with wave.open(str(FIXTURES/(PROMPTS[index][1]+".wav"))) as wav:
            assert (wav.getframerate(), wav.getsampwidth(), wav.getnchannels()) == (16000, 2, 1)
            x = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2")
        with self.guard:
            self.index = index
            self.first = self.last = 0
            self.begin = self.pos
            self.samples[self.pos:self.pos+len(x)] += x
            self.onset = self.pos+int(np.flatnonzero(np.abs(x)>300)[0])
            self.end = self.pos+len(x)
            event("input", index=index, ms=self.pos//16)

    def sample_rate(self):
        return 16000

    def record(self):
        if NOW()<self.deadline:
            return b""
        self.deadline += .01
        with self.guard:
            self.pos += 160
            return np.clip(self.samples[self.pos-160:self.pos], -32768, 32767).astype("<i2").tobytes()

    def reset(self, _):
        pass

    def play(self, pcm):
        x = np.frombuffer(pcm, dtype="<i2").astype(np.int32)
        # No physical sink. Model digital leakage after 27 and 43 ms.
        # A physical DAC serializes writes even if the OS schedules two in
        # the same capture period. Allow catch-up after a scheduling gap.
        if self.dac < self.pos-320:
            self.dac = self.pos
        for lag, gain in ((432, .95), (688, .26)):
            start = self.dac+lag
            self.samples[start:start+len(x)] += np.rint(x*gain).astype(np.int32)
        self.dac += len(x)
        if np.max(np.abs(x)) > 8 and (self.index != 1 or self.pos > self.end):
            if not self.first:
                self.first = self.pos
                event("sound", index=self.index, ms=self.pos//16)
            self.last = self.pos


class Frames:
    def __init__(self, loop):
        self.loop = loop
        self.at = self.reads = 0
        self.key = None

    def read(self):
        if NOW() < self.at:
            return
        self.at = NOW()+.065
        self.reads += 1
        index = self.loop.index
        key = PROMPTS[index][0]
        if index >= 2:
            key += "-%03d" % min(89,(self.loop.pos-self.loop.begin)//3200)
        if self.key != key:
            with Image.open(FIXTURES/(key+".jpg")) as f:
                rgb = f.convert("RGB")
                self.img = image.from_bytes(*rgb.size, image.Format.FMT_RGB888, rgb.tobytes())
            self.key = key
        return self.img

    video_jpeg = Camera.video_jpeg

    def close(self):
        self.img = None


def main():
    url, _ = configure(STATE)
    if url.hostname != "127.0.0.1" or STATE.is_symlink():
        raise RuntimeError("An isolated test identity on loopback is required")
    loop = Loop()
    panel = Panel()

    class Sink(Speaker):
        def play(self, raw):
            self.rendered = self.transform(raw)
            with loop.guard:
                loop.play(self.rendered)
            return 0

    def make_duplex(send):
        loop.deadline = NOW()
        return Duplex(send)

    fake = SimpleNamespace(audio=SimpleNamespace(Recorder=lambda **_: loop))
    with patch.dict(sys.modules, {"maix": fake}), patch("media.Speaker", Sink), patch("main.Busy"):
        ui = Assistant(link_factory=lambda: Link(STATE), camera_factory=lambda: Frames(loop),
                       duplex_factory=make_duplex)
        started = False
        manual = "--manual-stop" in sys.argv
        turns = cuts = last_render = 0
        try:
            while NOW()-loop.origin < 78:
                ui.tick()
                if ui.link.closed.is_set():
                    raise RuntimeError(ui.state)
                if ui.ready and not started:
                    assert ui.reply_cuts
                    ui.action("video")
                    assert ui.page == "consent" and not ui.cam and not ui.audio
                    ui.action("allow")
                    started = True
                if not ui.audio:
                    time.sleep(.005)
                    continue
                a = ui.audio
                if NOW()-last_render >= .14:
                    panel.render(ui, ui.preview)
                    last_render = NOW()
                if turns != ui.turn:
                    turns = ui.turn
                    event("turn", count=turns, ms=loop.pos//16)
                if cuts != ui.cut_turn:
                    cuts = ui.cut_turn
                    event("cut", turn=cuts, index=loop.index, after_ms=(loop.pos-loop.onset)//16)
                if loop.index and not loop.last and loop.pos-loop.end > 16000*12:
                    raise TimeoutError("No follow-up audio")
                if loop.index == 0 and loop.first and loop.pos >= loop.first+8000:
                    if manual:
                        ui.action("interrupt")
                    loop.prompt(1)
                elif loop.index and loop.last and loop.pos-loop.last > 28800 and loop.pos > loop.end:
                    if loop.index+1 == len(PROMPTS):
                        event("complete", packets=a.packets, images=ui.link.seq, turns=turns,
                              candidate_frames=a.candidate_frames, cut_turn=cuts, generation=ui.link.generation,
                              played_ms=10*a.played, dropped_ms=40*a.dropped, app_error=a.error)
                        assert turns == 4 and cuts == int(manual)
                        assert ui.link.generation == 0 and not a.dropped and not a.error
                        ui.action("end")
                        assert not (ui.cam or ui.audio or a.writer.is_alive() or a.thread.is_alive())
                        return
                    loop.prompt(loop.index+1)
                time.sleep(.004)
            raise TimeoutError("No complete digital answer")
        finally:
            ui.shutdown()


if __name__ == "__main__":
    main()
