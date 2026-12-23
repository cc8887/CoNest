#!/usr/bin/env python3
"""Camera feeder for CoNest O5 custom UI + headless o5-harness-rs.

Preserves the exact binary stdout framing expected by o5-harness-rs:
    [u32 LE len][len bytes RGB888 w*h*3]
while teeing every 2nd frame atomically into tmpfs (/dev/shm) so the CoNest
custom touch UI renders live camera video with zero camera contention.
"""
import os
import struct
import sys
import time

# Redirect fd 1 before importing maix so libmaix C-level stdout logs never
# corrupt the binary frame stream consumed by o5-harness-rs.
PIPE = os.dup(1)
os.dup2(os.open("/dev/null", os.O_WRONLY), 1)

from maix import camera, image  # noqa: E402
from maix._maix.camera import AeMode  # noqa: E402

args = sys.argv[1:]
W, H = 512, 384
if len(args) >= 2 and args[0].isdigit():
    W, H = int(args[0]), int(args[1])
    args = args[2:]
FPS = 15
if "--fps" in args:
    idx = args.index("--fps")
    if idx + 1 < len(args):
        FPS = int(args[idx + 1])
HMIRROR = "--hmirror" in args
VFLIP = "--vflip" in args
PREVIEW_PATH = os.environ.get("CONEST_PREVIEW_PATH", "").strip()
PREVIEW_TMP = f"{PREVIEW_PATH}.tmp" if PREVIEW_PATH else ""

cam = camera.Camera(W, H, image.Format.FMT_RGB888)
cam.set_fps(FPS)
cam.exp_mode(AeMode.Auto)
if HMIRROR:
    cam.hmirror(1)
if VFLIP:
    cam.vflip(1)

out = os.fdopen(PIPE, "wb", buffering=0)
seq = 0
try:
    while True:
        img = cam.read(block=False)
        if img is None:
            time.sleep(0.005)
            continue
        data = img.to_bytes()
        out.write(struct.pack("<I", len(data)))
        out.write(data)
        out.flush()
        seq += 1
        if PREVIEW_PATH and (seq == 1 or seq % 2 == 0):
            try:
                with open(PREVIEW_TMP, "wb") as f:
                    f.write(struct.pack("<III", W, H, seq))
                    f.write(data)
                os.replace(PREVIEW_TMP, PREVIEW_PATH)
            except OSError:
                pass
except (BrokenPipeError, KeyboardInterrupt):
    pass
finally:
    for p in (PREVIEW_TMP, PREVIEW_PATH):
        if p:
            try:
                os.unlink(p)
            except OSError:
                pass
    try:
        cam.close()
    except Exception:
        pass
