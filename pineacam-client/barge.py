"""In-process continuous WebRTC AEC and recoverable pause-confirm barge-in."""
from collections import deque
import math
import os
from pathlib import Path
import sys
import threading
import time
import numpy as np

ROOT = Path("/var/lib/conest-cam/duplex-v1")
_SILENCE = bytes(320)


def diagnostic(event, **fields):
    # Only fixed event names, status codes, modes and numbers. No exception
    # strings, child stderr, credentials, recognition text or media.
    try:
        print("CoNest assist", time.strftime("%Y-%m-%dT%H:%M:%S"), event,
              *(f"{key}={value}" for key, value in fields.items()), flush=True)
    except OSError:
        pass


def _delay_ms():
    raw = os.environ.get("CONEST_AEC_DELAY_MS", "50")
    try:
        return max(0, min(250, int(raw)))
    except ValueError:
        return 50


def _rms(samples):
    if not len(samples):
        return 0.
    return math.sqrt(float(samples @ samples) / len(samples))


def _pitch_score(window, threshold):
    """Look for repeated pitch periods over 40 ms, ignoring short metallic rings."""
    power = float(window @ window)
    if power < len(window) * threshold * threshold:
        return 0.
    ac = np.correlate(window, window, mode="full")[len(window)-1+25:len(window)+200]
    offset = int(np.argmax(ac))
    return float(ac[offset]) / power if offset+25 >= 42 else 0.


def _voice_ratio(samples):
    """Fraction of non-DC spectral energy inside the 150-2000 Hz human vowel band.

    At 16 kHz over 320 samples (20 ms), each rFFT bin is 50 Hz wide:
    bins 3..40 span 150-2000 Hz. Percussive keyboard clicks, mouse clicks and
    cutlery put much more energy above 2 kHz than voiced speech.
    """
    if len(samples) != 320:
        return 0.
    spec = np.abs(np.fft.rfft(samples)) ** 2
    total = float(np.sum(spec[1:]))
    if total <= 1e-6:
        return 0.
    return float(np.sum(spec[3:41])) / total


class WebRtcEcho:
    """Continuous 10 ms WebRTC APM (AEC3 + NS + HPF). Runs on every frame."""
    name = "webrtc"

    def __init__(self, rtc_module=None, delay_ms=None):
        if rtc_module is None:
            lib = ROOT / "lib"
            if lib.is_dir() and str(lib) not in sys.path:
                sys.path.insert(0, str(lib))
            from livekit import rtc as rtc_module
        self.delay_ms = _delay_ms() if delay_ms is None else max(0, min(250, int(delay_ms)))
        self.apm = rtc_module.AudioProcessingModule(
            echo_cancellation=True,
            noise_suppression=True,
            high_pass_filter=True,
            auto_gain_control=False,
        )
        self.mic = rtc_module.AudioFrame.create(16000, 1, 160)
        self.ref = rtc_module.AudioFrame.create(16000, 1, 160)

    def clean(self, mic, speaker):
        # MaixCAM2 runs 100% analog TX/RX gain; scale only APM's render copy
        # so the reference matches enclosure coupling without changing playout.
        if speaker != _SILENCE:
            samples = np.frombuffer(speaker, dtype="<i2").astype(np.int32)
            speaker = np.clip(samples * 3, -32768, 32767).astype("<i2").tobytes()
        self.ref.data.cast("B")[:] = speaker
        self.mic.data.cast("B")[:] = mic
        self.apm.process_reverse_stream(self.ref)
        self.apm.set_stream_delay_ms(self.delay_ms)
        self.apm.process_stream(self.mic)
        return bytes(self.mic.data)

    def reset(self):
        pass

    def close(self):
        self.apm = None


def load_webrtc_echo():
    """Return WebRtcEcho when livekit.rtc is installed, else None (fallback to Speex)."""
    try:
        return WebRtcEcho()
    except Exception:
        return None


def _load_webrtc_ns(rtc_module=None):
    """Return (apm, frame) configured for Noise Suppression + HPF only (no linear AEC)."""
    try:
        if rtc_module is None:
            lib = ROOT / "lib"
            if lib.is_dir() and str(lib) not in sys.path:
                sys.path.insert(0, str(lib))
            from livekit import rtc as rtc_module
        apm = rtc_module.AudioProcessingModule(
            echo_cancellation=False,
            noise_suppression=True,
            high_pass_filter=True,
            auto_gain_control=False,
        )
        return apm, rtc_module.AudioFrame.create(16000, 1, 160)
    except Exception:
        return None, None


class SubbandEcho:
    """20-band STFT magnitude-envelope echo suppressor + optional WebRTC NS/HPF.

    MaixCAM2's speaker nonlinearity + mic AGC break linear waveform correlation
    (LS ERLE ~0 dB), whereas 16 ms energy envelopes and STFT subband magnitudes
    remain strongly correlated. Uses a 512/256 (32 ms / 16 ms) periodic
    sqrt-Hann STFT for exact COLA reconstruction, direct zero-drop far ring
    ingestion (push_far) matching the official map_omni_cam2 pipeline, vectorized
    Pearson envelope delay locking, fast-attack/slow-release band smoothing with
    350 ms hangover, double-talk-safe 50th-percentile subband coupling G[b], and
    optional WebRTC NS+HPF (with linear AEC disabled).
    """
    name = "subband"

    def __init__(self, use_ns=True, rtc_module=None):
        self.lock = threading.Lock()
        self.sr = 16000
        self.frame = 512   # 32 ms power-of-2 FFT
        self.hop = 256     # 16 ms hop (62.5 hops/s)
        n = np.arange(self.frame, dtype=np.float32)
        self.win = np.sqrt(0.5 - 0.5 * np.cos(2.0 * np.pi * n / self.frame)).astype(np.float32)
        nbin = self.frame // 2 + 1  # 257
        freqs = np.geomspace(100.0, self.sr / 2.0, 21)
        edges = np.unique(np.round(freqs / (self.sr / self.frame)).astype(int))
        edges[0] = 0
        edges[-1] = nbin
        self.edges = edges
        self.nb = len(edges) - 1
        self.band_widths = np.diff(edges)
        centers = 0.5 * (edges[:-1] + edges[1:]) * (self.sr / self.frame)
        self.voice_mask = (centers >= 150.0) & (centers <= 3500.0)

        self.over = 2.0
        self.floor = 0.04
        self.gate_rms = 35.0
        self.band_gate = (self.gate_rms ** 2) * self.frame * (self.band_widths / float(nbin))
        self.total_gate = float(np.sum(self.band_gate))
        self.hangover_hops = 22  # 352 ms tail after far stops (official 350 ms)
        self.row_idx = np.arange(self.nb)

        # Separate streaming buffers for far (direct push_far) and near (clean).
        self.in_mic = np.zeros(self.hop, dtype=np.float32)
        self.in_far = np.zeros(self.hop, dtype=np.float32)
        self.ola_tail = np.zeros(self.hop, dtype=np.float32)
        self.out_buf = np.zeros(self.hop, dtype=np.float32)

        # Rolling history in 16 ms hop units (~1.54 s far bands, ~2.88 s envelopes).
        self.H_BANDS = 96
        self.far_bands = np.zeros((self.H_BANDS, self.nb), dtype=np.float32)
        self.H_ENV = 180
        self.far_env = np.zeros(self.H_ENV, dtype=np.float32)
        self.near_env = np.zeros(self.H_ENV, dtype=np.float32)
        self.far_step = 0
        self.near_step = 0
        self.direct_far = False
        self._last_far_step = 0
        self._far_idle_ticks = 0

        self.locked = False
        self.delay_hops = 5  # 80 ms initial prior
        self.delay_ms = 80.0
        self.delay_conf = 0.0
        self.cands = deque(maxlen=5)
        self.jumps = deque(maxlen=2)
        self.next_est = 24

        self.GH = 48
        self.g_hist = np.full((self.nb, self.GH), np.inf, dtype=np.float32)
        self.g_count = 0
        self.G = np.full(self.nb, 6.0, dtype=np.float32)
        self.g_seen = np.zeros(self.nb, dtype=bool)
        self.eF_tail = np.zeros(self.nb, dtype=np.float32)
        self.far_hang = 0

        self.pow_in = 0.0
        self.pow_out = 0.0
        self.ref_active = False
        self.excess_ratio = 1.0
        self.env_snr = 10.0

        self.apm = self.ns_frame = None
        if use_ns:
            self.apm, self.ns_frame = _load_webrtc_ns(rtc_module)

    @property
    def suppress_db(self):
        if self.pow_in > 1e-6 and self.pow_out > 1e-6:
            return 10.0 * math.log10(self.pow_in / self.pow_out)
        return 0.0

    def _band_energy(self, spec_mag2):
        return np.add.reduceat(spec_mag2, self.edges[:-1]).astype(np.float32)

    def _push_far_unlocked(self, pcm_bytes):
        if not pcm_bytes:
            return
        cur_f = np.frombuffer(pcm_bytes, dtype="<i2").astype(np.float32)
        self.in_far = np.concatenate((self.in_far, cur_f))
        while len(self.in_far) >= self.frame:
            xf = self.in_far[:self.frame]
            self.in_far = self.in_far[self.hop:]
            f_tail = xf[self.hop:]
            self.far_env[self.far_step % self.H_ENV] = math.sqrt(float(f_tail @ f_tail) / self.hop)
            F = np.fft.rfft(xf * self.win)
            self.far_bands[self.far_step % self.H_BANDS] = self._band_energy(
                F.real * F.real + F.imag * F.imag)
            self.far_step += 1

    def push_far(self, pcm_bytes):
        """Direct zero-drop far reference ingestion from the speaker write thread."""
        with self.lock:
            self.direct_far = True
            self._push_far_unlocked(pcm_bytes)

    def _sync_idle_far(self):
        # When aplay is closed/idle (before Turn 1 or after flush), keep far_step
        # advancing with zeros alongside near_step so clocks never accumulate offset.
        if self.far_step != self._last_far_step:
            self._last_far_step = self.far_step
            self._far_idle_ticks = 0
            return
        self._far_idle_ticks += 1
        if self._far_idle_ticks >= 12:
            while self.far_step < self.near_step:
                self.far_env[self.far_step % self.H_ENV] = 0.0
                self.far_bands[self.far_step % self.H_BANDS].fill(0.0)
                self.far_step += 1
            self._last_far_step = self.far_step

    def _estimate_delay(self):
        tip = min(self.far_step, self.near_step)
        n = min(tip, self.H_ENV)
        if n < 40:
            return
        fe = np.array([self.far_env[(tip - n + i) % self.H_ENV] for i in range(n)], dtype=np.float32)
        ne = np.array([self.near_env[(tip - n + i) % self.H_ENV] for i in range(n)], dtype=np.float32)
        if int(np.sum(fe > self.gate_rms)) < 12:
            return
        max_lag = min(40, len(fe) - 24)  # 16..640 ms
        if max_lag < 2:
            return
        L = len(fe) - max_lag
        x = fe[:L]
        xm = x - float(np.mean(x))
        x_norm = math.sqrt(float(xm @ xm))
        if x_norm < 1e-3:
            return
        y = ne[1:1 + L + max_lag - 1]
        cs1 = np.empty(len(y) + 1, dtype=np.float64)
        cs1[0] = 0.0
        np.cumsum(y, out=cs1[1:])
        cs2 = np.empty(len(y) + 1, dtype=np.float64)
        cs2[0] = 0.0
        np.cumsum(y * y, out=cs2[1:])
        sy = cs1[L:] - cs1[:-L]
        sy2 = cs2[L:] - cs2[:-L]
        y_var = np.maximum(sy2 - (sy * sy) / L, 1e-6)
        corr = np.correlate(y, xm, "valid")
        nc = corr / (x_norm * np.sqrt(y_var))
        best_c = float(np.max(nc))
        idx = int(np.argmax(nc >= best_c - 0.02))
        best_c = float(nc[idx])
        best_d = idx + 1
        self.delay_conf = best_c
        if best_c < 0.45:
            return
        if not self.locked:
            self.cands.append(best_d)
            if len(self.cands) >= 2:
                med = float(np.median(self.cands))
                if sum(1 for c in self.cands if abs(c - med) <= 2.0) >= 2:
                    self.delay_hops = int(round(med))
                    self.delay_ms = self.delay_hops * 16.0
                    self.locked = True
                    self.cands.clear()
                    diagnostic("subband_lock", delay_ms=round(self.delay_ms),
                               conf=round(best_c, 2), g_med=round(float(np.median(self.G)), 2))
            return
        if abs(best_d - self.delay_hops) <= 3:
            self.jumps.clear()
            if best_d != self.delay_hops:
                self.delay_hops = best_d
                self.delay_ms = best_d * 16.0
        else:
            self.jumps.append(best_d)
            if len(self.jumps) == 2 and abs(self.jumps[0] - self.jumps[1]) <= 2:
                self.delay_hops = int(round(0.5 * (self.jumps[0] + self.jumps[1])))
                self.delay_ms = self.delay_hops * 16.0
                self.jumps.clear()
                self.g_hist.fill(np.inf)
                self.g_count = 0
                self.g_seen.fill(False)
                diagnostic("subband_lock", delay_ms=round(self.delay_ms),
                           conf=round(best_c, 2), g_med=round(float(np.median(self.G)), 2))

    def _far_band_at(self, idx):
        if idx < 0 or idx >= self.far_step or idx < self.far_step - self.H_BANDS:
            return None
        return self.far_bands[idx % self.H_BANDS]

    def _process_near_hop(self, xm):
        m_tail = xm[self.hop:]
        self.near_env[self.near_step % self.H_ENV] = math.sqrt(float(m_tail @ m_tail) / self.hop)
        cur_step = self.near_step
        self.near_step += 1

        if self.near_step >= self.next_est:
            self._estimate_delay()
            self.next_est = self.near_step + (14 if not self.locked else 60)

        eF_ref = None
        if self.locked:
            b = cur_step - self.delay_hops
            for off in (-1, 0, 1):
                row = self._far_band_at(b + off)
                if row is not None:
                    eF_ref = row if eF_ref is None else np.maximum(eF_ref, row)
        else:
            # Before delay locks, cover 16..320 ms defensively.
            for k in range(1, 21, 2):
                row = self._far_band_at(cur_step - k)
                if row is not None:
                    eF_ref = row if eF_ref is None else np.maximum(eF_ref, row)

        if eF_ref is None:
            eF_ref = np.zeros(self.nb, dtype=np.float32)

        far_active_now = float(np.sum(eF_ref)) > self.total_gate
        if far_active_now:
            self.far_hang = self.hangover_hops
        elif self.far_hang > 0:
            self.far_hang -= 1
        self.ref_active = bool(far_active_now or self.far_hang > 0)

        N = np.fft.rfft(xm * self.win)
        if not self.ref_active:
            y = np.fft.irfft(N, self.frame).astype(np.float32) * self.win
            self.eF_tail.fill(0.0)
            self.excess_ratio = 1.0
            self.env_snr = 10.0
        else:
            eN = self._band_energy(N.real * N.real + N.imag * N.imag)
            if self.locked and far_active_now:
                ratio = np.where(eF_ref > self.band_gate * 4.0,
                                 np.sqrt(np.maximum(eN, 0.0) / np.maximum(eF_ref, 1e-6)),
                                 np.inf)
                self.g_hist[:, self.g_count % self.GH] = ratio
                self.g_count += 1
                if self.g_count >= 6 and (self.g_count % 8 == 0 or self.g_count <= 12):
                    s = np.sort(self.g_hist, axis=1)
                    cnt = np.sum(np.isfinite(s), axis=1)
                    ok = cnt >= 3
                    if ok.any():
                        pos = np.clip((cnt * 45) // 100, 0, self.GH - 1)
                        vals = s[self.row_idx, pos]
                        self.G[ok] = np.clip(vals[ok], 0.1, 30.0)
                        self.g_seen |= ok
                        if not self.g_seen.all():
                            self.G[~self.g_seen] = float(np.median(self.G[self.g_seen]))
            # Instantaneous near-end magnitude preserves crisp human speech onsets;
            # fast-attack / ~40 ms exponential decay on eF_tail covers echo & reverb,
            # while 352 ms hangover + post-subband ducking block model self-echo.
            self.eF_tail = np.maximum(eF_ref, 0.68 * self.eF_tail)
            hang_soft = 1.0 if far_active_now else 0.35
            magN = np.sqrt(np.maximum(eN, 1e-6))
            est = self.G * np.sqrt(np.maximum(self.eF_tail, 0.0))
            over = self.over if self.locked else 2.6
            g = np.clip((magN - over * est * hang_soft) / magN,
                        min(1.0, self.floor / hang_soft), 1.0)
            gbin = np.repeat(g, self.band_widths)
            y = np.fft.irfft(N * gbin, self.frame).astype(np.float32) * self.win

            if far_active_now:
                self.pow_in += float(np.sum(eN))
                self.pow_out += float(np.sum(eN * (g * g)))

            vm = self.voice_mask
            exc = np.maximum(0.0, magN[vm] - 1.75 * est[vm] * hang_soft)
            self.excess_ratio = float(np.sum(exc * exc)) / max(1e-6, float(np.sum(eN[vm])))
            self.env_snr = (math.sqrt(float(np.sum(eN[vm]))) /
                            (math.sqrt(float(np.sum((est[vm] * hang_soft) ** 2))) + 6400.0))

        out = self.ola_tail + y[:self.hop]
        self.ola_tail = y[self.hop:]
        return out

    def clean(self, mic, speaker):
        cur_m = np.frombuffer(mic, dtype="<i2").astype(np.float32)
        with self.lock:
            if not self.direct_far:
                self._push_far_unlocked(speaker)
            else:
                self._sync_idle_far()
            self.in_mic = np.concatenate((self.in_mic, cur_m))
            while len(self.in_mic) >= self.frame:
                out_hop = self._process_near_hop(self.in_mic[:self.frame])
                self.in_mic = self.in_mic[self.hop:]
                self.out_buf = np.concatenate((self.out_buf, out_hop))
            out10 = self.out_buf[:160]
            self.out_buf = self.out_buf[160:]
        pcm = np.rint(np.clip(out10, -32768.0, 32767.0)).astype("<i2").tobytes()
        if self.apm is not None:
            self.ns_frame.data.cast("B")[:] = pcm
            self.apm.process_stream(self.ns_frame)
            return bytes(self.ns_frame.data)
        return pcm

    def reset(self):
        with self.lock:
            self.eF_tail.fill(0.0)
            self.far_hang = 0
            self.next_est = self.near_step + 14

    def close(self):
        self.apm = None
        self.ns_frame = None


def load_subband_echo():
    """Return SubbandEcho (with optional WebRTC NS+HPF), always available on NumPy."""
    return SubbandEcho(use_ns=True)


def load_vad():
    """Return an aggressive WebRTC VAD (mode 3) when installed on the board, else None."""
    try:
        import webrtcvad
        return webrtcvad.Vad(3)
    except Exception:
        return None


def prewarm():
    """Pre-import optional native audio modules while idle (no sensors opened)."""
    try:
        lib = ROOT / "lib"
        if lib.is_dir() and str(lib) not in sys.path:
            sys.path.insert(0, str(lib))
        from livekit import rtc  # noqa: F401
    except Exception:
        pass
    try:
        import webrtcvad  # noqa: F401
    except Exception:
        pass


class BargeController:
    """Two-phase acoustic barge-in: strict voice-only pause, then verify in silence.

    Phase 1 (playing): require speaker-independent energy (residual fraction),
    strong human vocal-cord pitch, vowel-band dominance and aggressive VAD over
    ~100-180 ms before pausing local playout, rejecting both speaker echo and
    desk/keyboard clicks.
    Phase 2 (paused): once the hardware buffer and room reverb tail drain,
    confirm sustained human voice in physical silence to emit a turn cut, or
    smoothly resume playback without losing queued audio.
    """

    TRIGGER_WINDOW = 10    # 200 ms rolling window of 20 ms frames
    TRIGGER_HITS = 4       # 80 ms of strict pitched voiced speech to pause
    SILENT_SETTLE = 0.18   # 180 ms after last DAC block (>120 ms ALSA buffer + reverb)
    VERIFY_WINDOW = 0.32   # 320 ms silent verification window after settle
    VERIFY_HITS = 3        # 60 ms of clean speech in silence to confirm cut
    MAX_PAUSE = 0.70       # hard cap on any single pause
    RESUME_COOLDOWN = 1.40 # prevent rapid stutter loops after a false pause

    def __init__(self, enabled=True, vad=None):
        self.lock = threading.Lock()
        self.enabled = bool(enabled)
        self.vad = load_vad() if vad is None else (None if vad is False else vad)
        self.state = "idle"  # idle | paused | cut
        self.turn = 0
        self.paused_turn = 0
        self.pause_started = 0.
        self.cooldown_until = 0.
        self.events = deque(maxlen=16)
        self.trigger_votes = deque(maxlen=self.TRIGGER_WINDOW)
        self.trigger_pitched = deque(maxlen=self.TRIGGER_WINDOW)
        self.verify_votes = deque(maxlen=18)
        self.prev_aec = np.zeros(320, dtype=np.float32)
        self.pauses = self.resumes = self.cuts = 0

    def set_enabled(self, enabled):
        with self.lock:
            enabled = bool(enabled)
            if self.enabled == enabled:
                return
            self.enabled = enabled
            if not enabled:
                if self.state == "paused" and self.paused_turn:
                    self.events.append(("resume", self.paused_turn))
                    self.resumes += 1
                self.state = "idle"
                self.paused_turn = 0
                self.trigger_votes.clear()
                self.trigger_pitched.clear()
                self.verify_votes.clear()

    def is_paused(self, turn=0):
        with self.lock:
            return self.state == "paused" and (not turn or self.paused_turn == turn)

    def blocks_playout(self, turn=0):
        """True while playout for this turn must stay silent (paused or cut pending flush)."""
        with self.lock:
            if self.state == "paused":
                return not turn or self.paused_turn == turn
            if self.state == "cut":
                return not turn or self.turn == turn
            return False

    def drain_events(self):
        with self.lock:
            out = list(self.events)
            self.events.clear()
            return out

    def reset_turn(self, turn=0):
        with self.lock:
            if turn and turn != self.turn:
                return
            self.state = "idle"
            self.paused_turn = 0
            self.pause_started = 0.
            self.cooldown_until = 0.
            self.trigger_votes.clear()
            self.trigger_pitched.clear()
            self.verify_votes.clear()
            self.events.clear()

    def _vad_hits(self, pcm_20ms):
        if self.vad is None or len(pcm_20ms) != 640:
            return None
        return (int(self.vad.is_speech(pcm_20ms[:320], 16000)) +
                int(self.vad.is_speech(pcm_20ms[320:], 16000)))

    def observe(self, turn, now, last_play, aec_20ms, near_candidate, floor, aec_is_webrtc,
                fraction=1.0, clean_rms=None, ref_active=False, mic_clip=0.0, lag_ms=0, ref_rms=0,
                backend=None, delay_ms=0, env_snr=0.0):
        arr = np.frombuffer(aec_20ms, dtype="<i2").astype(np.float32)
        vad_hits = self._vad_hits(aec_20ms)
        with self.lock:
            if not self.enabled or turn <= 0:
                self.prev_aec = arr
                if self.state == "paused" and self.paused_turn:
                    self.events.append(("resume", self.paused_turn))
                    self.resumes += 1
                self.state = "idle"
                self.paused_turn = 0
                self.trigger_votes.clear()
                self.trigger_pitched.clear()
                self.verify_votes.clear()
                return "idle"
            if turn != self.turn:
                self.turn = turn
                self.state = "idle"
                self.paused_turn = 0
                self.pause_started = 0.
                self.cooldown_until = 0.
                self.trigger_votes.clear()
                self.trigger_pitched.clear()
                self.verify_votes.clear()
                self.prev_aec = np.zeros(320, dtype=np.float32)
            window = np.concatenate((self.prev_aec, arr))
            self.prev_aec = arr
            if self.state == "cut":
                return "cut"
            level = _rms(arr)
            vr = _voice_ratio(arr)
            if self.state == "idle":
                if now < self.cooldown_until:
                    return "idle"
                threshold = max(650., 3.4 * floor)
                pitch = _pitch_score(window, max(220., 1.5 * floor))
                min_frac = .45 if (ref_active and mic_clip >= .03) else .28
                independent = (not ref_active) or (
                    fraction >= min_frac and (clean_rms is None or clean_rms >= threshold * .75))
                if aec_is_webrtc:
                    vad_ok = vad_hits == 2 if vad_hits is not None else True
                    pitched_hit = bool(independent and level >= threshold and vad_ok and
                                       pitch >= (.48 if vad_hits is not None else .50) and vr >= .55)
                    # Only allow unpitched vowel continuation when speaker reference is silent;
                    # during active playback every Phase 1 hit must show vocal-cord pitch.
                    vowel_cont = bool(not ref_active and not pitched_hit and any(self.trigger_pitched) and
                                      vad_ok and level >= max(1200., 5.0 * floor) and vr >= .90)
                    hit = pitched_hit or vowel_cont
                else:
                    pitched_hit = bool(near_candidate and independent and level >= threshold * .85 and
                                       pitch >= .48 and vr >= .55)
                    hit = pitched_hit
                self.trigger_votes.append(hit)
                self.trigger_pitched.append(pitched_hit)
                if hit and sum(self.trigger_votes) >= self.TRIGGER_HITS and any(self.trigger_pitched):
                    self.state = "paused"
                    self.paused_turn = turn
                    self.pause_started = now
                    self.verify_votes.clear()
                    self.pauses += 1
                    self.events.append(("pause", turn))
                    aec_tag = backend or ("webrtc" if aec_is_webrtc else "speex")
                    diagnostic("pause", turn=turn, level=round(level),
                               clean=round(clean_rms if clean_rms is not None else level),
                               frac=round(fraction, 2), pitch=round(pitch, 2), vr=round(vr, 2),
                               floor=round(floor), ref=round(ref_rms), clip=round(mic_clip, 2),
                               lag_ms=round(lag_ms), d_ms=round(delay_ms), snr=round(env_snr, 2),
                               aec=aec_tag)
                return self.state

            # Phase 2: paused — wait for acoustic tail to drain, then verify in silence.
            settle_at = max(last_play + self.SILENT_SETTLE, self.pause_started + .04)
            if now >= settle_at:
                threshold = max(480., 2.6 * floor)
                pitch = _pitch_score(window, max(180., 1.3 * floor))
                vad_ok = vad_hits == 2 if vad_hits is not None else True
                voiced = bool(level >= threshold and vad_ok and
                              ((pitch >= .44 and vr >= .52) or
                               (level >= max(1000., 4.5 * floor) and vr >= .90)))
                self.verify_votes.append(voiced)
                if voiced and sum(self.verify_votes) >= self.VERIFY_HITS:
                    self.state = "cut"
                    self.paused_turn = 0
                    self.cuts += 1
                    self.events.append(("cut", turn))
                    diagnostic("confirm", turn=turn,
                               elapsed_ms=round(1000 * (now - self.pause_started)),
                               level=round(level), pitch=round(pitch, 2), vr=round(vr, 2))
                    return "cut"
            if now >= settle_at + self.VERIFY_WINDOW or now >= self.pause_started + self.MAX_PAUSE:
                self.state = "idle"
                self.paused_turn = 0
                self.trigger_votes.clear()
                self.trigger_pitched.clear()
                self.verify_votes.clear()
                self.cooldown_until = now + self.RESUME_COOLDOWN
                self.resumes += 1
                self.events.append(("resume", turn))
                diagnostic("resume", turn=turn,
                           elapsed_ms=round(1000 * (now - self.pause_started)))
            return self.state

    def close(self):
        with self.lock:
            self.state = "idle"
            self.paused_turn = 0
            self.events.clear()
            diagnostic("closed", pauses=self.pauses, resumes=self.resumes, cuts=self.cuts)
