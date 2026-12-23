"""Explicit offline, on-board test. No network, raw media files or saved images."""
import argparse
import json
import time
from pathlib import Path
from media import Busy, Camera, Duplex


def measure(seconds, label, disp):
    from maix import image
    samples = []
    a = Duplex(lambda _: None)
    cam = Camera()
    a.start()
    start = time.monotonic()
    last = start
    frames = 0
    try:
        while time.monotonic() - start < seconds:
            frame = cam.read()
            now = time.monotonic()
            if frame is not None and (not frames or now-last >= .85):
                jpeg = cam.jpeg()
                assert jpeg[:2] == b"\xff\xd8" and jpeg[-2:] == b"\xff\xd9"
                frames += 1
                last = now
                # Exercise both devices without replaying ambient sound.
                for _ in range(15):
                    a.play(bytes(1280))
                x = image.Image(640, 480)
                x.draw_string(30, 60, "CoNest  /  Local device test", image.COLOR_WHITE, 1.7)
                x.draw_string(30, 160, "CAM + MIC ON    NO UPLOAD", image.COLOR_GREEN, 1.4)
                x.draw_string(30, 240, "%s   %ds / %ds" % (label, now-start, seconds),
                              image.COLOR_WHITE, 1.4)
                x.draw_string(30, 330, "PCM packets: %d" % a.packets, image.COLOR_WHITE, 1.1)
                disp.show(x)
            if not samples or now-start >= len(samples)*30:
                rss = next(line for line in Path("/proc/self/status").read_text().splitlines()
                           if line.startswith("VmRSS:")).split()[1]
                samples.append(int(rss))
            if a.error or now - last > 2:
                raise RuntimeError(a.error or "capture timeout")
            time.sleep(.008)
    finally:
        a.close()
        cam.close()
    result = dict(label=label, seconds=round(time.monotonic()-start, 3), pcm=a.packets,
                  play10ms=a.played, read=cam.reads, jpeg=frames, rss_kib=samples)
    print("CHECK", json.dumps(result), flush=True)
    assert frames and a.packets >= (seconds - .35) * 24 and a.played > 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cycles", type=int, default=1)
    parser.add_argument("--seconds", type=int, default=5)
    args = parser.parse_args()
    from maix import display, touchscreen
    for i in range(args.cycles):
        with Busy():
            disp = display.Display()
            touch = touchscreen.TouchScreen()
            try:
                assert list(disp.size()) == [640, 480] and len(touch.read()) == 3
                measure(args.seconds, str(i+1), disp)
            finally:
                touch.close()
                disp.close()
                del touch, disp
        time.sleep(.5)


if __name__ == "__main__":
    main()
