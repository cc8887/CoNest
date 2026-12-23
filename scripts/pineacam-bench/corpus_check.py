"""Timed public video replay from the board. No camera, recorder or loudspeaker."""
import argparse
import json
import time
from PIL import Image
from main import Assistant
from replay import TestAudio, ROOT, NOW, BENCH_HOME
from transport import Link


class Clip:
    def __init__(self, run):
        self.run, self.reads, self.last = run, 0, None
        self.active = False

    def read(self):
        frame = min(24, int((NOW()-self.run.clock)*5)) if self.active else 0
        # Hold the last frame while waiting for an answer, retaining the video clock.
        if self.last and NOW()-self.last < .057:
            return None
        self.last = NOW()
        self.reads += 1
        path = ROOT / "corpus" / f"{self.run.current}-{frame:02d}.jpg"
        if getattr(self, "path", None) != path:
            self.path = path
            self.jpg = path.read_bytes()
            with Image.open(path) as im:
                self.preview = im.convert("RGB").resize((368, 276))
        return self.preview

    def video_jpeg(self):
        return self.jpeg()

    def jpeg(self):
        self.run.frames += 1
        return self.jpg

    def close(self):
        pass


class DigitalSink:
    def play(self, packet):
        assert len(packet) == 1280
        return 0

    def reset(self):
        pass


class Stream(TestAudio):
    def start(self):
        super().start()
        self.output = DigitalSink()
        self.run.ui.cam.active = True


class Suite:
    record = False
    interrupt = None
    questions = ("describe", "now", "watch", "focus")

    def __init__(self, cases):
        self.cases = cases
        self.origin = self.clock = NOW()
        self.current = cases[0]
        self.frames, self.index, self.prompt = 0, 0, self.questions[0]
        self.ui = Assistant(link_factory=lambda: Link(BENCH_HOME), camera_factory=lambda: Clip(self),
                            duplex_factory=lambda send: Stream(self, send))
        self.ui.picture = lambda frame: frame

    def event(self, kind, **kw):
        if kind == "say":
            self.clock, self.last, self.onset = NOW(), kw["last"], None
            self.frames = 0
        elif kind == "play" and kw["peak"] > 320 and self.onset is None:
            self.onset = round((NOW()-self.clock)*1000) - self.last

    def run(self):
        ui = self.ui
        started = False
        try:
            while NOW()-self.origin < 80:
                ui.tick()
                if ui.link.closed.is_set() or started and ui.page == "home":
                    raise RuntimeError(ui.state)
                if ui.ready and not started:
                    ui.action("video")
                    ui.action("allow")
                    started = True
                if ui.audio:
                    a = ui.audio
                    a.step()
                    elapsed = NOW()-self.clock
                    done = self.onset is not None and not a.speaker and NOW()-a.last_play > 1.15
                    if elapsed >= 5.2 and (done or elapsed >= 13):
                        result = dict(clip=self.current, turn=a.count, frames=self.frames, ms=self.onset,
                                      seconds=round(elapsed, 3), complete=done)
                        print("CLIP",json.dumps(result),flush=True)
                        self.index += 1
                        if self.index == len(self.cases) or not done:
                            return
                        self.current = self.cases[self.index]
                        a.phrase(self.questions[self.index % len(self.questions)])
                time.sleep(.004)
            raise TimeoutError("corpus")
        finally:
            ui.shutdown()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--start", type=int, default=1)
    parser.add_argument("--end", type=int, default=50)
    parser.add_argument("--group", type=int, choices=range(1,6), default=5)
    args = parser.parse_args()
    assert 1 <= args.start <= args.end <= 50
    # Alternate types to make stale scene descriptions visible in a single session.
    order = [i+j for i in range(1,11) for j in (0,20,10,40,30) if args.start <= i+j <= args.end]
    pending = [f"cam{i:02d}" for i in order]
    failures = 0
    while pending:
        suite = Suite(pending[:args.group])
        try:
            suite.run()
        except Exception as exc:
            print("FAIL",suite.current,type(exc).__name__,suite.ui.link.reason,flush=True)
        if suite.index == 0:
            failures += 1
            if failures >= 2:
                raise RuntimeError("repeated transport failure")
        else:
            failures = 0
        pending = pending[suite.index:]
        time.sleep(.8)


if __name__ == "__main__":
    main()
