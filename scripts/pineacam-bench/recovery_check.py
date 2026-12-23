"""Linux board recovery check. Use only digital sound, local frames and a fake transport."""
from collections import Counter
from pathlib import Path
import os
import signal
import sys
import time
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image
from fusion_check import BUSY, CLOCK, Loop
from main import Assistant
from panel import Panel
from speaker import Speaker
from test_client import LocalLink


def run():
    assert not BUSY.exists()
    loop = Loop()
    counts = Counter()
    cuts = []
    pids = []
    picture = Image.new("RGB", (416, 312), (55, 82, 104))
    preview = picture.resize((368, 276))
    frames = SimpleNamespace(read=lambda: picture, video_jpeg=lambda: b"sim", close=lambda: None)
    state = {"last": 0., "gap": 0., "render": 0.}

    class Sink(Speaker):
        def play(self, raw):
            self.rendered = self.transform(raw)
            loop.render(raw, self.rendered, self.volume)

        def reset(self):
            super().reset()
            loop.dac = loop.pos

    class Link(LocalLink):
        def send(self, value):
            if isinstance(value, bytes):
                assert len(value) == 1280
                now = CLOCK()
                if state["last"]:
                    state["gap"] = max(state["gap"], now-state["last"])
                state["last"] = now
                counts["packets"] += 1
            else:
                assert value["type"] in ("session.start", "play.cut")
                counts[value["type"]] += 1
                if value["type"] == "play.cut":
                    cuts.append((value["turn"], value["reason"]))

        def frame(self, jpeg, sample, capture=""):
            assert jpeg == b"sim"
            counts["frames"] += 1

    fake = SimpleNamespace(audio=SimpleNamespace(Recorder=lambda **kw: loop))
    with patch.dict(sys.modules, {"maix": fake}), patch("media.Speaker", Sink), patch("main.Busy"):
        start = CLOCK()
        ui = Assistant(link_factory=Link, camera_factory=lambda: frames)
        ui.picture = lambda _: preview
        panel = Panel()

        def event(kind, **fields):
            ui.receive(dict(type=kind, session="digital", generation=0, **fields))

        def tap(x, y, op):
            panel.render(ui, ui.preview)
            assert panel.hit(x, y) == op
            ui.action(op)

        def spin(check, timeout):
            end = CLOCK()+timeout
            while not check():
                if CLOCK() >= end:
                    raise TimeoutError((b.status, b.phase, b.reason, b.attempts))
                ui.tick()
                assert ui.audio is audio and not audio.error and ui.link.generation == 0
                if CLOCK()-state["render"] > .14:
                    assert not BUSY.exists()
                    panel.render(ui, ui.preview)
                    state["render"] = CLOCK()
                time.sleep(.004)

        def wait_ready():
            n = b.beats
            spin(lambda: b.status == "ready" and b.beats > n, 42)
            assert b.proc and b.proc.poll() is None and b.proc.pid not in pids
            pids.append(b.proc.pid)
            assert all(not Path("/proc", str(pid)).exists() for pid in pids[:-1])

        def fault(sig, expect):
            # Only signal a process created and still owned by this test.
            proc = b.proc
            assert proc.poll() is None and proc.pid == pids[-1]
            assert Path("/proc", str(proc.pid), "stat").read_text().split()[3] == str(os.getpid())
            mark = CLOCK()
            before = counts["packets"]
            print("fault injected", sig.name, "pid", proc.pid, flush=True)
            proc.send_signal(sig)
            spin(lambda: b.status != "ready", 8)
            assert b.confirmed is None
            if expect == "failed":
                spin(lambda: b.status == "failed", 5)
            else:
                wait_ready()
            assert proc.poll() is not None and counts["packets"] > before
            print("after", sig.name, b.status, "elapsed_s", round(CLOCK()-mark, 2),
                  "uploads", counts["packets"]-before, flush=True)

        def command(turn):
            # A single synthetic correction with a quiet two-path return.
            blocks, _, _ = loop.prepare("switch_language", 0)
            loop.taps = [(432, .65), (688, .17)]
            event("play.begin", turn=turn)
            origin = CLOCK()
            for j, block in enumerate(blocks):
                due = origin+max(0, j-3)*.04
                spin(lambda: CLOCK() >= due, 1)
                ui.receive(block)
            event("play.end", turn=turn)
            print("correction", turn, "accepted", (turn, "near_voice") in cuts, flush=True)
            assert cuts.count((turn, "near_voice")) == 1

        try:
            ui.receive(dict(type="av.ready", replyCuts=True))
            tap(170, 260, "video")
            tap(480, 116, "local_barge")
            assert not ui.audio and not ui.cam and ui.local_barge
            tap(400, 416, "allow")
            event("session.started", mode="video")
            event("listening")
            audio = ui.audio
            b = audio.barge
            wait_ready()
            command(1)
            fault(signal.SIGKILL, "ready")
            command(2)
            # Stall during silence. Recovery must not depend on new speech.
            fault(signal.SIGSTOP, "ready")
            assert b.restarts == 2
            command(3)
            fault(signal.SIGKILL, "failed")
            assert b.restarts == 2 and b.proc is None
            event("play.begin", turn=4)
            ui.receive(bytes(1280))
            tap(111, 417, "interrupt")
            assert cuts[-1] == (4, "manual")
            tap(320, 418, "assist_start")
            wait_ready()
            command(5)
            assert counts["session.start"] == 1 and ui.link.generation == 0
            assert not audio.dropped and not b.skipped and not b.expired
            assert counts["frames"] >= int((CLOCK()-start)*.85)
            assert state["gap"] < .5
            print("recovered", pids, "counts", dict(counts), "max_upload_gap_ms",
                  round(1000*state["gap"]), "elapsed_s", round(CLOCK()-start, 2), flush=True)
        finally:
            ui.shutdown()
        assert not b.worker.is_alive() and b.proc is None
        assert not ui.local_barge and all(not Path("/proc", str(pid)).exists() for pid in pids)
        print("closed without orphaned workers", flush=True)


if __name__ == "__main__":
    run()
