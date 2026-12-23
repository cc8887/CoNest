"""Controlled-input bench. Injects fixtures into the app, uses the real panel and speaker.

Requires a paired fixture-only TLS host. Does not construct a Recorder or Camera.
Captures only synthetic UI frames and returned synthetic speech, never desktop pixels.
"""
from speaker import Speaker
from collections import deque
import argparse
import json
from pathlib import Path
import time
import wave
from PIL import Image, ImageDraw
from transport import Link
from panel import Panel, font, SUN, INK

ROOT = Path(__file__).resolve().parent / "fixtures"
BENCH_HOME = ROOT.parent / "state"
NOW = time.monotonic
ZERO = bytes(1280)


def wav(name):
    with wave.open(str(ROOT / (name+".wav")), "rb") as f:
        assert (f.getnchannels(), f.getsampwidth(), f.getframerate()) == (1, 2, 16000)
        return f.readframes(f.getnframes())


class TestImage:
    def __init__(self, run):
        self.run = run
        self.reads = 0
        self.last = 0
        self.variant = None

    def read(self):
        if NOW() - self.last < .06:
            return None
        self.last = NOW()
        self.reads += 1
        choice = self.run.chart
        if self.run.interrupt == "scenes":
            offset = min(89, int((NOW()-self.run.clock)*5))
            choice = self.run.chart + "-%03d" % offset
        if self.variant != choice:
            self.variant = choice
            self.data = (ROOT / (self.variant+".jpg")).read_bytes()
            self.preview = Image.open(ROOT / (self.variant+".jpg")).convert("RGB").resize((368, 276))
            self.run.event("chart", name=self.variant)
        return self.preview

    def video_jpeg(self):
        return self.jpeg()

    def jpeg(self):
        return self.data

    def close(self):
        pass


class TestAudio:
    def __init__(self, run, send):
        self.run = run
        self.send = send
        self.level = self.packets = self.last_play = 0
        self.error = None
        self.speaker = deque()
        self.count = 0
        self.cut = None
        self.output = None

    def start(self):
        self.overlap = None
        self.prompt_at = None
        self.rendered = deque()
        if self.run.interrupt == "overlap":
            from media import VoiceGate
            self.overlap = VoiceGate()
            self.correction = wav("ask2")
            samples = memoryview(self.correction).cast("h")
            audible = [i for i, v in enumerate(samples) if abs(v) > 300]
            self.edges = audible[0], audible[-1]
            self.delayed = deque([ZERO]*4)
            self.noise = None
            if getattr(self.run, "noise", None):
                import numpy as np
                with wave.open(str(ROOT.parent/"noise"/(self.run.noise+".wav"))) as stream:
                    self.noise = np.frombuffer(stream.readframes(stream.getnframes()), dtype="<i2").astype(float)
                    self.noise *= 340 / max(1, np.std(self.noise))
                self.noise_pos = 0
        self.output = Speaker()
        self.run.clock = NOW()
        self.tx = self.rx = NOW()
        self.phrase(self.run.prompt)

    def phrase(self, name):
        self.pcm = wav(name)
        self.pos = 0
        self.count += 1
        self.cut = None
        self.first = True
        self.run.event("say", name=name, turn=self.count,
                       last=round(max(i for i, x in enumerate(memoryview(self.pcm).cast("h"))
                                      if abs(x)>300)/16))

    def step(self):
        if NOW() >= self.tx:
            if self.prompt_at and NOW() >= self.prompt_at:
                # Start the second voice during playback. No timer issues a stop.
                self.prompt_at = None
                self.run.chart = "b-front-640"
                self.count = 2
                self.pcm = self.correction
                self.pos = 0
                self.tx = NOW()
                self.onset = self.edges[0]
                self.run.event("say", name="ask2", turn=2, last=round(self.edges[1]/16))
            packet = self.pcm[self.pos:self.pos+1280].ljust(1280, b"\0")
            self.send(packet)
            if self.overlap and not self.first:
                self.check_overlap(packet)
            self.level = max(memoryview(packet).cast("h"))
            self.packets += 1
            self.pos += 1280
            self.tx += .04
        if self.speaker and NOW() >= self.rx:
            packet = self.speaker.popleft()
            rc = self.output.play(packet)
            if int(rc) != 0:
                raise RuntimeError("speaker write")
            self.last_play = NOW()
            if self.overlap:
                self.rendered.append(packet)
            if self.run.record:
                self.run.out.write(packet)
            self.run.event("play", turn=self.count, peak=max(memoryview(packet).cast("h")))
            self.rx = max(self.rx+.04, NOW()+.028)

    def check_overlap(self, packet):
        # Feed the production detector a local synthetic mic with delayed echo of
        # actual MAP speech. Only the original fixture ever goes to the gateway.
        import numpy as np
        ref = self.rendered.popleft() if self.rendered else ZERO
        echo = np.frombuffer(self.delayed.popleft(), dtype="<i2") * .25
        self.delayed.append(ref)
        if self.noise is not None:
            if self.noise_pos+640 > len(self.noise):
                self.noise_pos = 0
            echo += self.noise[self.noise_pos:self.noise_pos+640]
            self.noise_pos += 640
        mix = np.clip(echo + np.frombuffer(packet, dtype="<i2"), -32768, 32767).astype("<i2").tobytes()
        for i in range(0, 1280, 320):
            if self.overlap.push(mix[i:i+320], ref[i:i+320], True):
                sample = (self.pos+i+320)//2
                if not hasattr(self, "onset") or sample < self.onset:
                    self.run.event("early_candidate")
                    break
                self.run.event("voice_candidate", sample_ms=round((sample-self.onset)/16))
                self.overlap = None
                break

    def play(self, packet):
        if self.first and max(memoryview(packet).cast("h")) > 320:
            self.first = False
            self.run.event("reply", turn=self.count)
            if self.count == 1 and self.run.interrupt == "interrupt":
                self.cut = NOW() + .72
            if self.count == 1 and self.overlap:
                self.prompt_at = NOW() + .72
        if not self.speaker:
            self.rx = max(self.rx, NOW())
        self.speaker.append(packet)

    def flush(self):
        self.speaker.clear()
        self.output.reset()
        self.run.event("flush")

    def close(self):
        if self.output:
            self.output.reset()
            self.output = None


class Replay:
    def __init__(self, directory, chart, prompt, interrupt, screen):
        self.origin = NOW()
        self.chart = chart
        self.interrupt = interrupt
        self.prompt = prompt
        self.screen = screen
        self.panel = Panel()
        self.events = []
        self.record = directory
        self.frame = 0
        if directory:
            directory.mkdir(parents=True, exist_ok=False)
            self.out = (directory / "answer.pcm").open("wb")
        from main import Assistant
        self.ui = Assistant(link_factory=lambda: Link(BENCH_HOME), camera_factory=lambda *_: TestImage(self),
                            duplex_factory=lambda send: TestAudio(self, send))
        self.ui.picture = lambda frame: frame

    def event(self, kind, **kwargs):
        entry = dict(ms=round((NOW()-self.origin)*1000), kind=kind, **kwargs)
        if kind != "play":
            print("EVENT", json.dumps(entry, ensure_ascii=False), flush=True)
        self.events.append(entry)

    def render(self):
        from maix import image
        canvas = self.panel.render(self.ui, self.ui.preview)
        draw = ImageDraw.Draw(canvas)
        draw.rectangle((178, 10, 639, 70), fill="#0B2025")
        draw.rounded_rectangle((239, 14, 617, 63), 14, fill=SUN)
        tag = "公开视频" if self.interrupt == "scenes" else "模拟输入"
        draw.text((428, 37), tag + "   ·   现场麦克风和镜头关闭", fill=INK, font=font(20), anchor="mm")
        if self.screen:
            self.screen.show(image.from_bytes(640, 480, image.Format.FMT_RGB888, canvas.tobytes()))
        if self.record:
            canvas.save(self.record / ("%04d.jpg" % self.frame), quality=92)
            self.events.append(dict(kind="screen", frame=self.frame, ms=round((NOW()-self.origin)*1000)))
        self.frame += 1

    def run(self, mode):
        ui = self.ui
        last = 0
        started = snapped = automatic = False
        previous = None
        try:
            while NOW() - self.origin < (72 if self.interrupt == "reviews" else 48):
                ui.tick()
                if ui.link.closed.is_set():
                    raise RuntimeError("connection: " + ui.state)
                if ui.ready and not started:
                    self.event("connected")
                    if mode == "photo":
                        ui.action("tools")
                    ui.action(mode)
                    ui.action("allow")
                    started = True
                if ui.page == "home" and started:
                    raise RuntimeError("unexpected stop: " + ui.state)
                if mode == "photo" and ui.preview and not snapped:
                    snapped = True
                    ui.action("snap")
                    self.event("shutter")
                if snapped and (ui.result or ui.state == "retake"):
                    self.event("result", text=ui.result)
                    self.render()
                    if self.record:
                        time.sleep(1.5)
                    return ui.result
                a = ui.audio
                if a:
                    if self.interrupt == "reviews" and not automatic:
                        ui.action("auto")
                        automatic = True
                    if automatic and previous != (ui.review, ui.result):
                        previous = ui.review, ui.result
                        self.event("review", state=ui.review, text=ui.result, chart=self.chart)
                    if a.cut and NOW() >= a.cut:
                        self.event("interrupt")
                        ui.action("interrupt")
                        self.chart = "b-front-640"
                        a.phrase("ask2")
                    a.step()
                    if a.last_play and not a.first and not a.speaker and NOW() - a.last_play >= 2:
                        if self.interrupt == "reviews" and a.count <= 2:
                            self.chart = "b-front-640" if a.count == 1 else "c-front-640"
                            a.phrase("ask2" if a.count == 1 else "ask3")
                        elif self.interrupt in ("continuous", "scenes") and a.count == 1:
                            self.chart = "pan" if self.interrupt == "scenes" else "b-front-640"
                            self.clock = NOW()
                            a.phrase("action" if self.interrupt == "scenes" else "ask2")
                        elif not self.interrupt or a.count > 1:
                            self.event("end", packets=a.packets)
                            return "OK"
                if NOW()-last >= .20:
                    self.render()
                    last = NOW()
                time.sleep(.004)
            raise TimeoutError("demo")
        finally:
            ui.shutdown()
            if self.record:
                self.out.close()
                (self.record / "events.json").write_text(json.dumps(self.events, ensure_ascii=False))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["video", "audio", "interrupt", "overlap", "continuous", "reviews", "photo", "labels", "scenes"])
    parser.add_argument("--record", type=Path)
    parser.add_argument("--noise", choices=("tap", "tidy", "fan", "cutlery", "cooking"))
    args = parser.parse_args()
    from maix import display
    screen = display.Display()
    if screen:
        try:
            if args.mode == "labels":
                truth = {"a": "南瓜小米糊  2816", "b": "紫薯燕麦糊  7534",
                         "c": "苹果山药糊  4927", "d": "红枣玉米糊  8053"}
                visible = masked = 0
                for i in range(30):
                    hidden = i % 3 == 2
                    k = "abcd"[i%4]
                    variant = "masked-640" if hidden else ["front-640", "far-1280", "front-1280",
                                                          "far-640", "front-640"][i//6]
                    src = k+"-"+variant
                    got = Replay(None, src, None, False, screen).run("photo")
                    if hidden:
                        masked += int(not got)
                    else:
                        visible += int(got == truth[k])
                    print("LABEL", i, src, repr(got), flush=True)
                print("SUMMARY", visible, "/20", masked, "/10", flush=True)
            else:
                prompt = {"video": "ask", "continuous": "ask", "reviews": "ask", "scenes": "scene",
                          "interrupt": "ask_long", "overlap": "ask_long", "audio": "short"}.get(args.mode)
                flow = args.mode if args.mode in ("interrupt", "overlap", "continuous", "reviews", "scenes") else None
                chart = "carrot" if args.mode == "scenes" else "a-front-640"
                run = Replay(args.record, chart, prompt, flow, screen)
                run.noise = args.noise
                run.run("video" if flow else args.mode)
        finally:
            screen.close()


if __name__ == "__main__":
    main()
