"""One pinned CoNest connection. No cloud endpoints or provider credentials."""
import http.client
import json
import os
from pathlib import Path
import queue
import ssl
import socket
import threading
from urllib.parse import urlsplit

HOME = Path("/var/lib/conest-cam")


def configure(home):
    config = json.loads((home / "gateway.json").read_text())
    url = urlsplit(config["url"])
    if (url.scheme != "wss" or not url.hostname or url.username is not None or
            url.path != "/lan/ws" or url.query or url.fragment):
        raise ValueError("A fixed TLS gateway is required")
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_verify_locations(cafile=str(home / "gateway.pem"))
    return url, ctx


def save_token(path, token):
    if not isinstance(token, str) or not 16 <= len(token) <= 256 or not token.isascii():
        raise ValueError("Invalid device token")
    tmp = path.with_suffix(".new")
    with os.fdopen(os.open(tmp, os.O_CREAT | os.O_TRUNC | os.O_WRONLY | os.O_NOFOLLOW,
                           0o600), "w") as out:
        out.write(token)
    os.replace(tmp, path)


class Link:
    """A Link is never reused across reconnects. All queues are session-local."""
    def __init__(self, home=HOME):
        self.home = home
        self.events = queue.Queue(128)
        self.outbox = queue.Queue(32)
        self.images = queue.Queue(1)
        self.closed = threading.Event()
        self.session = None
        self.generation = 0
        self.guard = threading.RLock()
        self.worker = None
        self.https = None
        self.reason = "offline"
        self.seq = 0

    def connect(self):
        self.worker = threading.Thread(target=self._run, daemon=True)
        self.worker.start()

    def wait(self):
        if self.worker:
            self.worker.join(.75)

    def close(self, reason="offline"):
        with self.guard:
            if self.closed.is_set():
                return
            self.reason = reason
            self.closed.set()
            self.session = None
            for pending in (self.images, self.outbox, self.events):
                while True:
                    try:
                        pending.get_nowait()
                    except queue.Empty:
                        break
            # The WebSocket owner leaves its context on the next recv timeout.
            # Interrupt a blocked POST without waiting for the image response.
            sock = self.https.sock if self.https else None
            if sock:
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

    def send(self, message):
        with self.guard:
            if self.closed.is_set() or (isinstance(message, bytes) and not self.session):
                return
            try:
                self.outbox.put_nowait((self.session, self.generation, message))
            except queue.Full:
                self.close("congested")

    def frame(self, jpeg, sample, capture=""):
        with self.guard:
            if not self.session or self.closed.is_set():
                return
            self.seq += 1
            try:
                self.images.get_nowait()
            except queue.Empty:
                pass
            self.images.put_nowait((self.session, self.generation, self.seq, sample, capture, jpeg))

    def _frames(self, url, ctx, token):
        conn = http.client.HTTPSConnection(url.hostname, url.port, context=ctx, timeout=3)
        conn.auto_open = False
        self.https = conn
        missed = False
        try:
            while not self.closed.is_set():
                try:
                    sid, gen, seq, sample, capture, jpeg = self.images.get(timeout=.15)
                except queue.Empty:
                    continue
                if self.closed.is_set() or sid != self.session or gen != self.generation:
                    continue
                headers = {"Authorization": "Bearer " + token, "Content-Type": "image/jpeg",
                           "X-Cam-Session": sid, "X-Cam-Frame": str(seq), "X-Cam-Sample": str(sample),
                           "X-Cam-Generation": str(gen), "X-Cam-Capture": capture}
                try:
                    if conn.sock is None:
                        conn.timeout = 1.2 if sample else 3
                        conn.connect()
                    if self.closed.is_set() or sid != self.session or gen != self.generation:
                        continue
                    conn.request("POST", "/lan/frames", jpeg, headers=headers)
                    response = conn.getresponse()
                    response.read(512)
                    status = response.status
                except ssl.SSLError:
                    raise
                except (OSError, http.client.HTTPException):
                    # Never retransmit a picture with ambiguous delivery.
                    # Allow a single transport gap on the auxiliary image
                    # socket while the authenticated control link is healthy.
                    conn.close()
                    status = 0
                if sid != self.session or gen != self.generation:
                    continue
                if status == 204:
                    missed = False
                elif sample and not missed and status in (0, 409, 502, 503, 504):
                    missed = True
                    conn.close()
                else:
                    print("CoNest frame refused", status, seq, sample, flush=True)
                    self.close("frame_error")
        except Exception as e:
            if not self.closed.is_set():
                print("CoNest frame error", type(e).__name__, flush=True)
            self.close("frame_error")
        finally:
            conn.close()

    def _sender(self, ws):
        try:
            while not self.closed.is_set():
                try:
                    sid, gen, msg = self.outbox.get(timeout=.1)
                except queue.Empty:
                    continue
                if self.closed.is_set() or sid != self.session or gen != self.generation:
                    continue
                if isinstance(msg, bytes):
                    ws.send(msg)
                else:
                    ws.send(json.dumps({**msg, "session": sid, "generation": gen}))
        except Exception:
            self.close()

    def _run(self):
        from websockets.sync.client import connect
        try:
            url, ctx = configure(self.home)
            token_file = self.home / "device.token"
            token = token_file.read_text().strip() if token_file.is_file() else ""
            headers = {"X-CoNest-Profile": "pineacam-v1"}
            if token:
                headers["Authorization"] = "Bearer " + token
            # Use only the dedicated gateway certificate and the configured IP, no system proxy.
            with connect(url.geturl(), ssl=ctx, additional_headers=headers, proxy=None,
                         open_timeout=4, close_timeout=.4, ping_interval=1, ping_timeout=2,
                         compression=None, max_size=32768) as ws:
                if self.closed.is_set():
                    return
                threading.Thread(target=self._sender, args=(ws,), daemon=True).start()
                while not self.closed.is_set():
                    try:
                        raw = ws.recv(timeout=.06)
                    except TimeoutError:
                        continue
                    if self.closed.is_set():
                        return
                    if isinstance(raw, bytes):
                        if len(raw) != 1280:
                            raise ValueError("Invalid PCM")
                        self.events.put_nowait(raw)
                        continue
                    msg = json.loads(raw)
                    kind = msg.get("type")
                    if kind == "hello" and not token:
                        self.send({"type": "pair_request", "name": "CoNest CAM",
                                   "surfaces": ["pineacam"]})
                    elif kind == "paired":
                        token = msg["token"]
                        save_token(token_file, token)
                    elif kind == "auth_ok" and token:
                        threading.Thread(target=self._frames, args=(url, ctx, token),
                                         daemon=True).start()
                        self.send({"type": "av.hello", "version": 1})
                    elif kind == "av.error":
                        self.close(msg.get("code", "cloud_error"))
                    elif kind in ("auth_error", "pair_error", "pair_expired"):
                        self.close("pair_again")
                    else:
                        self.events.put_nowait(msg)
        except FileNotFoundError:
            self.close("setup")
        except ssl.SSLError:
            self.close("certificate")
        except Exception as e:
            if not self.closed.is_set():
                print("CoNest link error:", type(e).__name__, flush=True)
            self.close()
        finally:
            self.close()
