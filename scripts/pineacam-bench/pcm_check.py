"""Check client playout through aplay and an isolated ALSA file/null device on Linux.

No microphone, speakers, display, network, or provider. Run with the client on
PYTHONPATH. The only inputs are generated tones and the synthetic ask_long WAV.
"""
import hashlib
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from types import SimpleNamespace
from unittest.mock import patch
import wave

import numpy as np
from media import Duplex
from speaker import DEFAULT_VOLUME, gain


class SyntheticMic:
    def __init__(self):
        self.due = time.monotonic()
        self.bytes = np.rint(3600*np.sin(2*np.pi*np.arange(160)*200/16000)).astype("<i2").tobytes()

    def sample_rate(self):
        return 16000

    def record(self):
        if time.monotonic() < self.due:
            return b""
        self.due += .010
        return self.bytes

    def reset(self, _):
        pass


def run():
    with wave.open(str(Path(__file__).parent/"fixtures"/"ask_long.wav")) as f:
        assert (f.getnchannels(), f.getsampwidth(), f.getframerate()) == (1, 2, 16000)
        samples = np.frombuffer(f.readframes(f.getnframes()), dtype="<i2")
    # A phase-continuous signal through every packet edge and a speech section.
    tone = np.rint(14000*np.sin(2*np.pi*np.arange(32000)*277/16000)).astype("<i2")
    # End both source sections at zero. An abrupt splice into an all-zero
    # packet invokes the deliberate 64-sample declick ramp, checked separately
    # in the client tests. Here we want to detect even one unplanned gap.
    speech = samples[:64000].copy()
    for section in (tone, speech):
        section[-80:] = np.rint(section[-80:]*np.linspace(1., 0., 80)).astype("<i2")
    source = np.concatenate((tone, speech, tone))
    assert len(source) == 128000
    raw = source.tobytes()
    processes = []
    spawn = subprocess.Popen
    fake = SimpleNamespace(audio=SimpleNamespace(Recorder=lambda **kw: SyntheticMic()))

    with TemporaryDirectory(prefix="conest-null-") as tmp:
        target = Path(tmp)/"sink.raw"
        conf = Path(tmp)/"alsa.conf"
        conf.write_text('pcm.conestcheck { type file slave.pcm { type null } file "'
                        +str(target)+'" format "raw" }')

        def file_sink(cmd, **opts):
            if cmd[:3] != ["aplay", "-D", "plughw:0,1"]:
                raise RuntimeError("Unexpected command")
            opts["env"]["ALSA_CONFIG_PATH"] = str(conf)
            p = spawn(["aplay", "-D", "conestcheck", *cmd[3:]], **opts)
            processes.append(p)
            return p

        with patch.dict(sys.modules, {"maix": fake}), patch("speaker.subprocess.Popen", file_sink):
            a = Duplex(lambda _: None)
            a.in_reply = True
            a.start()
            try:
                start = time.monotonic()
                for i in range(200):
                    # Measured gateway pattern: 4-packet lead, then 40 ms
                    # cadence, with occasional 20 ms delivery jitter.
                    due = start + max(0, i-3)*.040 + (.020 if i%11 == 7 else 0.)
                    time.sleep(max(0., due-time.monotonic()))
                    a.play(raw[i*1280:(i+1)*1280])
                a.in_reply = False
                time.sleep(.55)
            finally:
                a.close()
            assert not a.error and not a.dropped
            # The mock mic must actually challenge playback with voice-like input.
            assert a.candidate_frames > 0
            assert a.played == 800 and a.packets >= 195 and len(processes) == 1
            assert processes[0].poll() is not None
        output = target.read_bytes()
        # Compute the expected waveform independently of the runtime transform.
        want = source.astype(np.float32)
        want[:64] *= np.linspace(0, gain(DEFAULT_VOLUME), 64, dtype=np.float32)
        want[64:] *= gain(DEFAULT_VOLUME)
        expected = np.rint(want).astype("<i2")
        data = np.frombuffer(output, dtype="<i2")
        # The silence transition can only be non-zero after the last sample.
        mismatches = int(np.sum(data[:len(expected)] != expected)) if len(data) >= len(expected) else len(expected)
        print("PCM_FILE", "samples", len(expected), "mismatches", mismatches,
              "peak", int(np.abs(data).max()), "mic_packets", a.packets,
              "sha256", hashlib.sha256(output[:len(raw)]).hexdigest())
        assert not mismatches and not a.underruns


if __name__ == "__main__":
    run()
