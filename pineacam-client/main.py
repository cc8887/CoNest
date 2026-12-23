"""CoNest home-screen application. Touch consent is required for each live session."""
import math
from pathlib import Path
import queue
import signal
import threading
import time
import numpy as np
from PIL import Image
from barge import BargeController, diagnostic, prewarm
from media import Busy, Camera, Duplex, chime
from panel import Panel
from speaker import DEFAULT_VOLUME
from transport import Link


class SceneWatch:
    """Only used to invalidate labels and schedule a fresh sample, not to identify products."""
    def __init__(self):
        self.anchor = None
        self.since = 0
        self.checked = False

    def update(self, preview, now):
        current = np.asarray(preview.convert("L").resize((80, 60)), dtype=np.float32)
        changed = self.anchor is None or np.mean((current-self.anchor)**2) > 36
        if changed:
            self.anchor, self.since, self.checked = current, now, False
        return changed, not self.checked and now-self.since >= 1.1


class Assistant:
    def __init__(self, link_factory=Link, camera_factory=Camera, duplex_factory=Duplex,
                 o5_apps=None):
        self.link_factory = link_factory
        self.camera_factory = camera_factory
        self.duplex_factory = duplex_factory
        self.link = self.audio = self.cam = self.busy = None
        self.page = "home"
        self.mode = self.code = self.result = self.state = ""
        self.ready = self.alarm = self.playing = False
        self.deadline = None
        self.seconds = 180
        self.expire = self.retry_at = self.level = 0
        self.volume = DEFAULT_VOLUME
        self.reply_cuts = self.reply_pause = self.local_barge = False
        self.turn = self.cut_turn = self.paused_turn = 0
        self.can_interrupt = self.stopped_at = 0
        self.notice = ""
        self.notice_until = 0
        self.origin = self.last_frame = self.shutter = self.last_picture = 0
        self.capture = None
        self.watch = SceneWatch()
        self.review = ""
        self.auto = False
        self.review_at = -math.inf
        self.review_sent = False
        self.review_count = 0
        self.preview = None
        self.running = True
        self.switch_target = ""
        if o5_apps is None:
            o5_apps = {
                "stock": Path("/maixapp/modelbest/current/apps/map_omni_cam2/o5-harness-rs").is_file(),
                "conest": Path("/maixapp/apps/conest_o5/main.py").is_file(),
            }
        self.has_o5_stock = bool(o5_apps.get("stock"))
        self.has_o5_conest = bool(o5_apps.get("conest"))
        self.retry()

    def retry(self):
        if self.link:
            self.link.close()
        self.link = self.link_factory()
        self.code = ""
        self.ready = self.reply_cuts = self.reply_pause = False
        self.state = "connecting"
        self.link.connect()

    def remaining(self):
        return self.seconds if not self.deadline else max(0, math.ceil(self.deadline-time.monotonic()))

    def ttl(self):
        return max(0, math.ceil(self.expire-time.monotonic()))

    def finish(self, reason=None):
        network = self.page == "live" and self.mode != "local"
        if network:
            self.link.close()
            self.ready = False
            self.retry_at = time.monotonic() + (3 if reason else .3)
        audio, cam, busy = self.audio, self.cam, self.busy
        self.audio = self.cam = self.busy = self.preview = self.capture = None
        self.mode = self.review = self.result = ""
        self.playing = self.auto = self.review_sent = False
        self.local_barge = False
        self.turn = self.cut_turn = self.paused_turn = 0
        self.review_count = 0
        self.review_at = -math.inf
        self.watch = SceneWatch()
        self.level = self.origin = self.last_frame = self.last_picture = self.shutter = 0
        self.expire = self.can_interrupt = self.stopped_at = 0
        self.page = "home"
        self.state = reason or ("ready" if self.ready else "offline")
        if network or (reason and reason != "offline"):
            self.notice = reason or "ended"
            self.notice_until = time.monotonic()+5
        try:
            if audio:
                audio.close()
        finally:
            try:
                if cam:
                    cam.close()
            finally:
                if busy:
                    busy.__exit__(None, None, None)

    def _start(self):
        # Only a local preview or the confirmation button can take the device.
        if self.mode == "local":
            if self.page != "tools":
                return
        elif (self.page != "consent" or self.mode not in ("video", "audio", "photo")
              or not self.ready or self.link.closed.is_set()):
            return
        self.busy = Busy().__enter__()
        self.notice = ""
        self.expire = time.monotonic()+900
        self.page = "live"
        self.state = "waiting"
        if self.mode == "local":
            self.cam = self.camera_factory()
            self.state = "local"
        else:
            if self.mode in ("audio", "video"):
                diagnostic("consent", mode=self.mode, enabled=int(self.local_barge),
                           reply_cuts=int(self.reply_cuts))
            self.link.send({"type": "session.start", "mode": self.mode})

    def invalidate(self, notify=True):
        if self.capture and notify:
            self.link.send({"type": "capture.cancel", "capture": self.capture})
        self.capture = None
        self.result = self.review = ""
        self.review_sent = False

    def inspect_label(self, now):
        if not self.cam or not self.preview or self.review == "checking" or now-self.review_at < 2.6:
            return
        self.invalidate()
        self.watch.update(self.preview, now)
        self.watch.checked = True
        self.review_at, self.review = now, "checking"
        self.review_count += 1
        self.link.send({"type": "capture.request"})

    def stop_reply(self, turn, reason):
        if (not self.reply_cuts or not self.audio or not self.playing or
                turn != self.turn or turn <= self.cut_turn):
            return
        self.cut_turn = turn
        self.paused_turn = 0
        diagnostic("cut", turn=turn, reason=reason)
        if reason == "near_voice":
            self.stopped_at = time.monotonic()
        self.audio.reply_turn = 0
        self.audio.in_reply = False
        self.playing = False
        self.audio.flush()
        self.state = "listening"
        self.link.send({"type": "play.cut", "turn": turn, "reason": reason})

    def action(self, op):
        if op == "exit" and self.page == "home":
            self.running = False
        elif op == "retry" and not self.ready and self.page == "home":
            self.retry()
        elif op == "end":
            self.finish()
        elif op == "tools" and self.page == "home":
            self.page = "tools"
        elif op == "launch_o5_stock" and self.page == "tools" and self.has_o5_stock:
            self.switch_target = "map_omni_cam2"
            self.running = False
        elif op == "launch_o5_conest" and self.page == "tools" and self.has_o5_conest:
            self.switch_target = "conest_o5"
            self.running = False
        elif op == "timer" and self.page == "tools":
            self.page = "timer"
        elif self.page == "timer" and op in ("less", "more", "reset", "toggle"):
            value = self.remaining()
            active = self.deadline is not None
            if op == "toggle":
                active = not active
            elif op == "reset":
                value, active = 180, False
            else:
                value += 60 if op == "more" else -60
            self.seconds = max(1, min(3599, value))
            self.deadline = time.monotonic()+self.seconds if active else None
        elif op == "dismiss":
            self.alarm = False
        elif op == "local" and self.page == "tools":
            self.mode = op
            self._start()
        elif ((op in ("video", "audio") and self.page == "home")
              or (op == "photo" and self.page == "tools")):
            if self.ready and not self.link.closed.is_set():
                self.mode = op
                self.local_barge = bool(self.reply_cuts and op in ("video", "audio"))
                self.page = "consent"
            elif self.state not in ("pair", "connecting"):
                self.retry()
        elif (op == "local_barge" and self.page == "consent" and self.reply_cuts
              and self.mode in ("video", "audio")):
            self.local_barge = not self.local_barge
            diagnostic("selection", enabled=int(self.local_barge))
        elif (op == "assist_start" and self.page == "live" and self.audio and self.reply_cuts
              and self.mode in ("video", "audio") and not self.link.closed.is_set()):
            self.local_barge = not self.local_barge
            diagnostic("toggle", mode=self.mode, enabled=int(self.local_barge), source="touch")
            if hasattr(self.audio, "set_barge"):
                self.audio.set_barge(self.local_barge)
            elif self.local_barge:
                self.audio.enable_barge()
            if not self.local_barge and self.paused_turn:
                turn, self.paused_turn = self.paused_turn, 0
                if self.reply_pause:
                    self.link.send({"type": "play.resume", "turn": turn})
        elif op == "allow" and self.page == "consent":
            self._start()
        elif op == "again" and self.mode == "photo":
            self.finish()
        elif op == "snap" and self.cam and self.mode == "photo" and self.state == "photo":
            self.state = "checking"
            self.link.send({"type": "capture.request"})
        elif op in ("quieter", "louder") and self.audio and self.page == "live":
            self.volume = max(0, min(100, self.volume + (10 if op == "louder" else -10)))
            self.audio.volume = self.volume
        elif op in ("auto", "inspect") and self.page == "live" and self.mode == "video" and self.audio:
            if op == "auto":
                self.auto = not self.auto and self.review_count < 12
                self.invalidate()
                self.watch = SceneWatch()
            else:
                self.inspect_label(time.monotonic())
        elif (op == "interrupt" and self.audio and self.page == "live"
              and self.state != "waiting" and time.monotonic() >= self.can_interrupt):
            if self.reply_cuts:
                self.stop_reply(self.turn, "manual")
                return
            # Compatibility with 0.3 gateways that only support hard reset.
            self.can_interrupt = time.monotonic()+.8
            self.invalidate(False)
            self.watch = SceneWatch()
            self.audio.flush()
            self.playing = False
            self.state = "waiting"
            self.link.generation += 1
            self.origin = self.last_frame = self.audio.packets
            self.link.send({"type": "interrupt"})

    def receive(self, msg):
        if self.link.closed.is_set():
            return
        if isinstance(msg, bytes):
            if self.audio and self.playing:
                self.audio.play(msg)
                self.state = "speaking"
            return
        kind = msg.get("type")
        if kind == "pair_code":
            self.code = msg["code"]
            self.state = "pair"
        elif kind == "av.ready" and self.state in ("connecting", "pair", "offline"):
            self.ready = True
            self.reply_cuts = msg.get("replyCuts") is True
            self.reply_pause = msg.get("replyPause") is True
            self.code = ""
            self.state = "ready"
        elif kind == "av.error":
            self.finish(msg.get("code", "cloud_error"))
        elif self.page != "live" or self.mode == "local":
            return
        elif kind == "session.started" and not self.link.session and self.state == "waiting":
            if (not msg.get("session") or msg.get("mode") != self.mode or msg.get("generation") != 0):
                self.finish("protocol")
                return
            self.link.session = msg["session"]
            if self.mode == "photo":
                self.cam = self.camera_factory(1280, 960)
                self.state = "photo"
        elif (not self.link.session or msg.get("session") != self.link.session
              or msg.get("generation") != self.link.generation):
            return
        elif kind == "listening" and self.state == "waiting" and self.mode in ("video", "audio"):
            if not self.audio:
                if self.mode == "video":
                    self.cam = self.camera_factory()
                if self.link.closed.is_set():
                    self.finish("offline")
                    return
                # Keep streaming while the assistant speaks. O5 owns turn-taking.
                self.audio = self.duplex_factory(self.link.send)
                self.audio.volume = self.volume
                diagnostic("stream", mode=self.mode, enabled=int(self.local_barge),
                           reply_cuts=int(self.reply_cuts), reply_pause=int(self.reply_pause))
                if hasattr(self.audio, "set_barge"):
                    self.audio.set_barge(bool(self.local_barge and self.reply_cuts))
                elif self.local_barge and self.reply_cuts:
                    self.audio.enable_barge()
                self.audio.start()
            self.state = "listening"
        elif kind == "play.begin" and self.audio:
            if self.reply_cuts:
                turn = msg.get("turn")
                if type(turn) is not int or turn <= self.turn:
                    return
                if self.paused_turn and self.paused_turn != turn:
                    self.paused_turn = 0
                self.turn = turn
                self.stopped_at = 0
                self.audio.reply_turn = turn
                self.audio.in_reply = True
            self.playing = True
            self.state = "speaking"
        elif (kind == "play.end" and self.audio and self.reply_cuts and
              msg.get("turn") == self.turn):
            self.audio.in_reply = False
            if not self.audio.speaker and not self.paused_turn:
                self.audio.reply_turn = 0
        elif (kind == "play.cut" and self.audio and self.reply_cuts and
              msg.get("turn") == self.turn):
            turn = msg["turn"]
            if turn > self.cut_turn:
                self.cut_turn = turn
                self.paused_turn = 0
                if msg.get("reason") == "superseded":
                    self.stopped_at = time.monotonic()
                self.audio.reply_turn = 0
                self.audio.in_reply = False
                self.playing = False
                self.audio.flush()
                self.state = "listening"
                diagnostic("cut", turn=turn, reason=msg.get("reason", "server"))
        elif kind == "capture.ready" and self.cam and self.mode == "photo":
            self.capture = msg["capture"]
            self.shutter = self.cam.reads + 3
        elif kind == "capture.ready" and self.mode == "video":
            if self.review == "checking":
                self.capture = msg["capture"]
            else:
                self.link.send({"type": "capture.cancel", "capture": msg["capture"]})
        elif kind == "capture.busy" and self.mode == "video":
            self.review = "retake"
        elif kind == "label":
            if msg.get("capture") == self.capture and self.capture:
                self.result = msg.get("text", "")[:36]
                if self.mode == "video":
                    self.review = "ready" if self.result else "retake"
                else:
                    self.state = "ready" if self.result else "retake"
                self.capture = None

    def picture(self, frame):
        return Image.frombytes("RGB", (368, 276), frame.resize(368, 276).to_bytes())

    def tick(self):
        now = time.monotonic()
        if self.deadline and now >= self.deadline:
            self.deadline = None
            self.alarm = True
            if self.page != "live":
                chime()
        if self.page == "live" and now >= self.expire:
            self.finish("timeout")
            return
        if self.link.closed.is_set():
            if self.ready or self.state in ("connecting", "pair"):
                self.ready = False
                self.code = ""
                if self.page == "consent" or (self.page == "live" and self.mode != "local"):
                    self.finish(self.link.reason)
                else:
                    self.state = self.link.reason
                self.retry_at = now+3
            elif now >= self.retry_at and self.link.reason not in ("pair_again", "setup"):
                self.retry()
        else:
            for _ in range(64):
                try:
                    self.receive(self.link.events.get_nowait())
                except queue.Empty:
                    break
        if self.audio:
            if self.audio.error:
                self.finish("audio_error")
                return
            self.level = self.audio.level
            helper = getattr(self.audio, "barge", None)
            if isinstance(helper, BargeController):
                for event, turn in helper.drain_events():
                    if turn != self.turn or not self.playing or turn <= self.cut_turn:
                        continue
                    if event == "pause":
                        if self.paused_turn != turn:
                            self.paused_turn = turn
                            if self.reply_pause:
                                self.link.send({"type": "play.pause", "turn": turn})
                    elif event == "resume":
                        if self.paused_turn == turn:
                            self.paused_turn = 0
                            if self.reply_pause:
                                self.link.send({"type": "play.resume", "turn": turn})
                    elif event == "cut" and self.local_barge:
                        self.stop_reply(turn, "near_voice")
            paused = bool(self.paused_turn) or (isinstance(helper, BargeController) and helper.is_paused(self.turn))
            if (self.state == "speaking" and not paused and not self.audio.speaker and
                    (not self.reply_cuts or not self.audio.in_reply) and
                    now-self.audio.last_play > (.16 if self.reply_cuts else .45)):
                self.state = "listening"
                if self.reply_cuts:
                    self.playing = False
                    self.audio.reply_turn = 0
                    self.paused_turn = 0
        if self.cam:
            frame = self.cam.read()
            if frame is not None:
                if now-self.last_picture >= .16:
                    self.preview = self.picture(frame)
                    self.last_picture = now
                    if self.mode == "video" and (self.auto or self.review):
                        changed, stable = self.watch.update(self.preview, now)
                        if changed and self.review:
                            self.invalidate()
                        if self.review == "checking" and now-self.review_at > 9:
                            self.invalidate()
                            self.review = "retake"
                        if self.auto and stable and self.review_count < 12 and now-self.review_at >= 4:
                            self.inspect_label(now)
                            if self.review_count >= 12:
                                self.auto = False
                if self.mode == "photo" and self.shutter and self.cam.reads >= self.shutter:
                    jpeg = self.cam.jpeg()
                    self.cam.close()
                    self.cam = self.preview = None
                    self.link.frame(jpeg, 0, self.capture)
                elif self.mode == "video" and self.audio:
                    packets = self.audio.packets
                    # Anchor to absolute 25-packet windows. Adding 25 to the last
                    # observed packet drifts whenever a camera read skips a tick.
                    n = packets - self.origin
                    unit, offset = divmod(n, 25)
                    target = self.origin + unit * 25 + 17
                    if offset >= 17 and self.last_frame < target:
                        if self.capture and not self.review_sent:
                            self.link.frame(self.cam.jpeg(), n*640, self.capture)
                            self.review_sent = True
                        else:
                            jpeg = self.cam.video_jpeg() if self.reply_cuts else self.cam.jpeg()
                            self.link.frame(jpeg, n*640)
                        self.last_frame = target

    def shutdown(self):
        self.finish()
        self.link.close()
        if hasattr(self.link, "wait"):
            self.link.wait()


def main():
    from maix import app, display, image, touchscreen
    threading.Thread(target=prewarm, daemon=True).start()
    panel = Panel()
    screen = display.Display()
    touch = touchscreen.TouchScreen()
    ui = Assistant()
    signal.signal(signal.SIGTERM, lambda *_: setattr(ui, "running", False))
    down = True  # Ignore any touch still held from the launcher.
    last = 0
    try:
        while ui.running and not app.need_exit():
            x, y, pressed = touch.read()
            clicked = pressed and not down
            down = bool(pressed)
            try:
                if clicked:
                    ui.action(panel.hit(x, y))
                ui.tick()
            except FileExistsError:
                ui.finish("busy")
            except Exception as e:
                print("CoNest device error:", type(e).__name__, flush=True)
                ui.finish("camera")
            now = time.monotonic()
            if clicked or now-last >= (.14 if ui.page == "live" else .4):
                canvas = panel.render(ui, ui.preview)
                screen.show(image.from_bytes(640, 480, image.Format.FMT_RGB888, canvas.tobytes()))
                last = now
            time.sleep(.005)
    finally:
        ui.shutdown()
        touch.close()
        screen.close()
        if ui.switch_target:
            try:
                app.switch_app(ui.switch_target)
            except Exception as e:
                print("CoNest switch_app failed:", type(e).__name__, flush=True)


if __name__ == "__main__":
    main()
