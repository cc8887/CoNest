"""Image-only CAM QA. No network, audio or saved camera images."""
from pathlib import Path
import json
import time
from PIL import Image
from main import SceneWatch
from media import Busy, Camera

ROOT = Path(__file__).resolve().parent/"fixtures"


def replay():
    # Exercise movement and hold detection on every frame of the public corpus.
    watch = SceneWatch()
    total = changes = stable = 0
    for i in range(1, 51):
        for j in range(25):
            with Image.open(ROOT/"corpus"/f"cam{i:02d}-{j:02d}.jpg") as img:
                change, ready = watch.update(img.convert("RGB").resize((368,276)), total/5)
                changes += int(change)
                if ready:
                    watch.checked = True
                    stable += 1
                total += 1
    print("PUBLIC",json.dumps(dict(clips=50, frames=total, changes=changes, stable=stable)),flush=True)
    watch = SceneWatch()
    targets = [f"{k}-{view}-640" for k in "abcd" for view in ("front", "masked", "front", "far", "front")]
    for i, label in enumerate(targets):
        with Image.open(ROOT/(label+".jpg")) as img:
            frame = img.convert("RGB").resize((368,276))
        assert watch.update(frame,i*2) == (True,False), label
        assert watch.update(frame,i*2+1.2) == (False,True), label
        watch.checked = True
        assert watch.update(frame,i*2+1.6) == (False,False), label
    print("PACKAGE",len(targets),flush=True)


def local(seconds):
    from maix import display, image
    with Busy():
        screen = display.Display()
        cam = None
        try:
            cam = Camera()
            watch = SceneWatch()
            changed = held = ticks = 0
            start = time.monotonic()
            while time.monotonic()-start < seconds:
                raw = cam.read()
                now = time.monotonic()
                if raw is not None and now-start >= ticks/5:
                    small = raw.resize(368,276)
                    img = Image.frombytes("RGB",(368,276),small.to_bytes())
                    diff, ready = watch.update(img,now)
                    changed += int(diff)
                    if ready:
                        held += 1
                        watch.checked = True
                    ticks += 1
                    x = image.Image(640,480)
                    x.draw_string(30,100,"CoNest / Camera only", image.COLOR_WHITE,1.5)
                    x.draw_string(30,190,"NO MIC   NO AUDIO   NO UPLOAD", image.COLOR_GREEN,1.1)
                    x.draw_string(30,280,"Frames  %d" % ticks,image.COLOR_WHITE,1.3)
                    screen.show(x)
                time.sleep(.008)
            print("LOCAL",json.dumps(dict(seconds=seconds,read=cam.reads,ticks=ticks,changes=changed,stable=held)),flush=True)
            assert ticks >= seconds*4
        finally:
            if cam:
                cam.close()
            screen.close()


if __name__ == "__main__":
    import sys
    if "--camera-only" in sys.argv:
        local(20)
    else:
        replay()
