"""Continuous PCM sink for MaixCAM2. Only this application's gain is changed."""
import os
import select
import subprocess
import threading
import time
import numpy as np


DEFAULT_VOLUME = 30
SILENT_PACKET = bytes(1280)


def gain(volume):
    return (max(0, min(100, volume)) / 100.) ** 1.6


class Speaker:
    def __init__(self, duplex=False):
        self.proc = None
        self.duplex = duplex
        self.volume = DEFAULT_VOLUME
        self.rendered = b""
        self.last_gain = 0.
        self.tail = 0
        self.underruns = 0

    def transform(self, raw):
        # Ramp once at stream edges or gain changes, never at every PCM
        # boundary. An unexpected gap starts with a short fade to zero.
        quiet = raw == SILENT_PACKET
        if quiet and self.tail == 0:
            self.last_gain = 0.
            return raw
        data = np.frombuffer(raw, dtype="<i2").astype(np.float32)
        n = min(len(data), 64)
        target = 0. if quiet else gain(self.volume) if self.duplex else .1
        if quiet:
            data[:n] = np.linspace(self.tail, 0, n, dtype=np.float32)
        elif self.last_gain != target:
            data[:n] *= np.linspace(self.last_gain, target, n, dtype=np.float32)
            data[n:] *= target
        else:
            data *= target
        self.last_gain = target
        result = np.rint(data).clip(-32768, 32767).astype("<i2")
        self.tail = int(result[-1])
        return result.tobytes()

    def _count_underruns(self, errors):
        # Drain aplay diagnostics without storing any raw messages.
        with errors:
            for line in errors:
                if b"underrun" in line.lower():
                    self.underruns += 1

    def _open(self):
        self.proc = subprocess.Popen(
            ["aplay", "-D", "plughw:0,1", "-t", "raw", "-f", "S16_LE",
             "-c", "1", "-r", "16000", "-F", "20000", "-B", "120000", "-R", "40000"],
            stdin=subprocess.PIPE, bufsize=0, stderr=subprocess.PIPE,
            env={**os.environ, "LC_ALL": "C"})
        threading.Thread(target=self._count_underruns, args=(self.proc.stderr,), daemon=True).start()
        os.set_blocking(self.proc.stdin.fileno(), False)

    def play(self, raw):
        if self.proc is None:
            self._open()
        pcm = self.transform(raw)
        stream = self.proc.stdin
        deadline = time.monotonic() + .12
        offset = 0
        while offset < len(pcm):
            n = stream.write(pcm[offset:])
            if n:
                offset += n
                continue
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([], [stream], [], remaining)[1]:
                raise BufferError("Playback backlog")
        self.rendered = pcm
        return 0

    def reset(self):
        self.rendered = b""
        self.last_gain = 0.
        self.tail = 0
        p, self.proc = self.proc, None
        if p:
            try:
                if p.poll() is None:
                    p.terminate()
                p.stdin.close()
                p.wait(timeout=.12)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
