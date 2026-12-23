#!/usr/bin/env python3
"""MaixCAM2 continuous 2 fps formula-monitor stream pusher for CoNest `/lan/stream/formula`.

Captures lightweight 384x288 RGB frames, computes a local L0 frame-difference motion
score (0..100) right on the board, and pushes JPEG frames over LAN with the paired
device Bearer token. Never prints or logs the device token.
"""
import argparse
import json
import os
from pathlib import Path
import signal
import sys
import time
import urllib.error
import urllib.request
import numpy as np

DEFAULT_TOKEN_FILE = Path("/var/lib/conest-cam/device.token")
DEFAULT_O5_CONFIG = Path("/root/o5_conest_config.json")


def compute_motion(prev_gray: np.ndarray | None, cur_gray: np.ndarray) -> float:
    """Return 0..100 normalized mean absolute pixel difference between two thumbnails."""
    if prev_gray is None or prev_gray.shape != cur_gray.shape:
        return 100.0
    diff = np.abs(cur_gray.astype(np.int16) - prev_gray.astype(np.int16))
    return round(float(np.mean(diff)) * (100.0 / 255.0), 2)


def resolve_endpoint_and_token(url_arg: str, token_file: Path) -> tuple[str, str]:
    token = ""
    if token_file.is_file():
        token = token_file.read_text(encoding="utf-8").strip()
    url = url_arg.strip()
    if (not url or not token) and DEFAULT_O5_CONFIG.is_file():
        try:
            cfg = json.loads(DEFAULT_O5_CONFIG.read_text(encoding="utf-8"))
            for m in cfg.get("tools", {}).get("custom", {}).get("mcp", []):
                if isinstance(m, dict) and m.get("name") == "conest":
                    if not url and m.get("endpoint"):
                        base = str(m["endpoint"]).split("/lan/")[0].rstrip("/")
                        url = f"{base}/lan/stream/formula"
                    if not token:
                        auth = str((m.get("headers") or {}).get("Authorization", "")).strip()
                        if auth.lower().startswith("bearer "):
                            token = auth[7:].strip()
                    break
        except (OSError, ValueError):
            pass
    return url, token


def post_frame(url: str, token: str, jpeg_bytes: bytes, ts_ms: int, motion: float, timeout: float = 12.0) -> dict | None:
    req = urllib.request.Request(
        url,
        data=jpeg_bytes,
        headers={
            "Content-Type": "image/jpeg",
            "Authorization": f"Bearer {token}",
            "X-Conest-Timestamp-Ms": str(ts_ms),
            "X-Conest-Motion": f"{motion:.2f}",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status == 200:
                return json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        return None
    return None


def post_autonomous_event(url: str, token: str, event_payload: dict, timeout: float = 12.0) -> dict | None:
    """Push a CAM-perceived structured formula event to CoNest `POST /lan/events/formula`."""
    req = urllib.request.Request(
        url,
        data=json.dumps(event_payload, ensure_ascii=False).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status in (200, 202):
                return json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        return None
    return None


def main() -> int:
    parser = argparse.ArgumentParser(description="MaixCAM2 continuous formula stream pusher")
    parser.add_argument("--url", default=os.environ.get("CONEST_FORMULA_URL", ""), help="CoNest /lan/stream/formula URL")
    parser.add_argument("--token-file", default=os.environ.get("CONEST_CAM_TOKEN_FILE", str(DEFAULT_TOKEN_FILE)))
    parser.add_argument("--fps", type=float, default=2.0)
    parser.add_argument("--width", type=int, default=448)
    parser.add_argument("--height", type=int, default=336)
    parser.add_argument("--quality", type=int, default=70)
    args = parser.parse_args()

    url, token = resolve_endpoint_and_token(args.url, Path(args.token_file))
    if not url or not token:
        print("formula_pusher: missing --url or device token", file=sys.stderr, flush=True)
        return 1

    from maix import camera, image
    from maix._maix.camera import AeMode

    running = True

    def _stop(*_):
        nonlocal running
        running = False

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)

    cam = camera.Camera(args.width, args.height, image.Format.FMT_RGB888)
    cam.set_fps(max(5, int(args.fps * 3)))
    cam.exp_mode(AeMode.Auto)

    interval = 1.0 / max(0.5, min(5.0, args.fps))
    prev_gray = None
    next_at = time.monotonic()
    print(f"formula_pusher: streaming {args.width}x{args.height} @ {args.fps}fps -> {url}", flush=True)
    try:
        while running:
            now = time.monotonic()
            if now < next_at:
                time.sleep(min(0.05, next_at - now))
                continue
            next_at = now + interval
            frame = cam.read(block=False)
            if frame is None:
                continue
            rgb = np.frombuffer(frame.to_bytes(), dtype=np.uint8).reshape((args.height, args.width, 3))
            # Fast decimated grayscale thumbnail (64x48) for L0 motion score.
            small = rgb[::6, ::6, :]
            gray = ((small[:, :, 0].astype(np.uint16) * 77 + small[:, :, 1].astype(np.uint16) * 150 + small[:, :, 2].astype(np.uint16) * 29) >> 8).astype(np.uint8)
            motion = compute_motion(prev_gray, gray)
            prev_gray = gray

            jpeg = bytes(frame.to_jpeg(quality=args.quality).to_bytes())
            res = post_frame(url, token, jpeg, int(time.time() * 1000), motion)
            if res and res.get("event"):
                ev = res["event"]
                print(
                    f"formula_pusher: EVENT time={ev.get('localTime')} grams={ev.get('formulaGrams')}g "
                    f"({ev.get('scoopCount')}x{ev.get('gramsPerScoop')}g) conf={ev.get('confidence')} trigger={res.get('triggerId', '')}",
                    flush=True,
                )
    finally:
        try:
            cam.close()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
