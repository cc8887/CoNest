"""Deterministic near-end overlap test of the actual board Duplex and SpeexDSP loop.
Uses virtual 10 ms PCM periods, no microphone, output device, LAN connection or MAP.
"""
from math import ceil
from pathlib import Path
import sys
import wave
import numpy as np
from media import DuplexFilter
from speaker import Speaker


def data(name):
    with wave.open(str(Path(__file__).resolve().parent/"fixtures"/(name+".wav")), "rb") as wav:
        return np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2").astype(float)


def trial(seed, noisy, human, far, near, holdout=False, background=None):
    rng = np.random.default_rng(seed)
    # Two delayed components of the rendered speaker stream, plus background noise.
    count = 240*160
    offset = seed*527 % (len(far)-count)
    ref = far[offset:offset+count]
    mic = rng.normal(0, 250 if noisy else 35, count)
    if background is not None:
        index = seed*11579 % (len(background)-count)
        sound = background[index:index+count]
        mic += sound*340/max(1, np.std(sound))
    delay = int(rng.integers(2048, 2960)) if holdout else 2560
    if "--short-delay" in sys.argv:
        delay = int(rng.integers(320, 960)) if holdout else 432
    gain0 = float(rng.uniform(.14, .34)) if holdout else .22
    for lag, gain in [(delay, gain0), (delay+256, .07)]:
        mic[lag:] += ref[:-lag]*gain
    first = 0
    if human:
        start = int(rng.integers(8000,16000)) if holdout else 8000 + seed*223
        s = near[:count-start]
        mic[start:start+len(s)] += s
        first = (start+int(np.argmax(np.abs(s)>300)))/16
    samples = np.clip(mic,-32768,32767).astype("<i2").tobytes()
    reference = ref.astype("<i2").tobytes()
    dsp = DuplexFilter()
    player = Speaker(duplex=True)
    try:
        for i in range(240):
            block = reference[i*320:i*320+320]
            rendered = player.transform(block)
            _, triggered = dsp.feed(samples[i*320:i*320+320], rendered, True)
            if triggered:
                return round((i+1)*10-first)
    finally:
        dsp.close()
    return None


def echo_trial(seed, effect, human):
    """Fixed playback and identical leakage for each negative/positive pair."""
    rng = np.random.default_rng(seed)
    count = 240*160
    start = int(rng.integers(8000, 14000))
    far = data("ask_long")
    offset = int(rng.integers(0, len(far)-count))
    player = Speaker(duplex=True)
    player.volume = (30, 40, 60)[seed % 3]
    source = far[offset:offset+count].astype("<i2").tobytes()
    reference = b"".join(player.transform(source[i:i+1280])
                         for i in range(0, len(source), 1280))
    ref = np.frombuffer(reference, dtype="<i2").astype(float)
    lag = int(rng.integers(320, 2700))
    def delayed(n):
        return np.pad(ref, (n, 0))[:count]

    path = delayed(lag) + .28*delayed(lag+256)
    if effect == "variable":
        path[count//2:] = (delayed(lag+160)-.34*delayed(lag+400))[count//2:]
    multiplier = .75 if effect == "linear" else (2.4, 4., 6.)[(seed//3) % 3]
    leak = path*multiplier
    if effect in ("saturated", "variable"):
        leak = 7200*np.tanh(leak/7200)
    mic = leak + rng.normal(0., 95, count)
    onset = 0.
    if human:
        near = data(("ask3", "ask", "short", "ref")[seed%4])[:count-start]
        mic[start:start+len(near)] += near
        onset = (start+int(np.flatnonzero(np.abs(near)>300)[0]))/16
    pcm = np.clip(mic,-32768,32767).astype("<i2").tobytes()
    dsp = DuplexFilter()
    try:
        for off in range(0, len(pcm), 320):
            _, cut = dsp.feed(pcm[off:off+320], reference[off:off+320], True)
            if cut:
                return round((off+320)/32 - onset)
    finally:
        dsp.close()
    return None


def echo_suite():
    count = 6 if "--quick" in sys.argv else 24
    base = 1800 if "--unseen" in sys.argv else 900
    for effect in ("linear", "amplified", "saturated", "variable"):
        negative = [echo_trial(base+i, effect, False) for i in range(count)]
        positive = [echo_trial(base+i, effect, True) for i in range(count)]
        print(effect, "pairs", count, "false", sum(x is not None for x in negative),
              "early", sum(x is not None and x<0 for x in positive),
              "within500", sum(x is not None and 0<=x<=500 for x in positive),
              "miss", positive.count(None), "ms", positive, flush=True)


def main():
    if "--echo" in sys.argv:
        return echo_suite()
    far = data("ask_long")
    near = [data(name) for name in ("ask2", "ask", "short")]
    if "--kitchen" in sys.argv:
        extra = "--unseen" in sys.argv
        if extra:
            near = [data(name) for name in ("wait","ask3","ref","now","focus","describe")]
        base = 600 if extra else 300
        for k, name in enumerate(("tap","tidy","cutlery","fan","cooking")):
            with wave.open(str(Path(__file__).resolve().parent/"noise"/(name+".wav"))) as f:
                background = np.frombuffer(f.readframes(f.getnframes()), dtype="<i2").astype(float)
            samples = [trial(base+12*k+i, False, True, far, near[i%len(near)], True, background) for i in range(12)]
            false = sum(trial(base+12*k+i, False, False, far, None, True, background) is not None for i in range(12))
            print("kitchen",name,"within500",sum(v is not None and 0<=v<=500 for v in samples),
                  "false",false,"samples",samples,flush=True)
        return
    stress = "--stress" in sys.argv
    holdout = stress or "--holdout" in sys.argv
    base = 200 if stress else 100 if holdout else 0
    for noisy in (False, True):
        results = [trial(i+base, noisy, True, far, near[i%3], holdout) for i in range(30)]
        valid = sorted(x for x in results if x is not None and x >= 0)
        false = sum(trial(i+base, noisy, False, far, None, holdout) is not None for i in range(30))
        print("synthetic", "noisy" if noisy else "quiet", "detected", len(valid), "of 30",
              "within500", sum(x <= 500 for x in valid),
              "p95_ms", valid[ceil(.95*len(valid))-1] if valid else None,
              "false", false, "of 30", "samples", results, flush=True)


if __name__ == "__main__":
    main()
