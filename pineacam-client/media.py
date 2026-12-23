"""MaixCAM2 full-duplex audio with continuous AEC and pause-confirm barge-in."""
import ctypes as ct
from collections import deque
import math
import os
from pathlib import Path
import threading
import time
import numpy as np
from barge import BargeController, _voice_ratio, diagnostic, load_subband_echo, load_webrtc_echo
from speaker import DEFAULT_VOLUME, SILENT_PACKET, Speaker


class Busy:
    def __init__(self, path="/maixapp/modelbest/run/busy"):
        self.path = Path(path)
        self.pid = str(os.getpid())

    def __enter__(self):
        self.path.parent.mkdir(exist_ok=True, parents=True)
        with self.path.open("x") as f:
            f.write(self.pid)
        return self

    def __exit__(self, *args):
        if self.path.exists() and self.path.read_text().strip() == self.pid:
            self.path.unlink()


class Echo:
    """SpeexDSP 10 ms blocks with a 200 ms adaptive echo tail (fallback AEC)."""
    name = "speex"

    def __init__(self):
        lib = self.lib = ct.CDLL("libspeexdsp.so.1")
        lib.speex_echo_state_init.restype = ct.c_void_p
        ptr = lib.speex_echo_state_init(160, 3200)
        if not ptr:
            raise MemoryError("AEC")
        self.state = ct.c_void_p(ptr)
        rate = ct.c_int(16000)
        lib.speex_echo_ctl(self.state, 24, ct.byref(rate))
        self.output = ct.create_string_buffer(320)

    def clean(self, mic, speaker):
        # The app gain leaves the playback reference well below the mic on
        # this board. Scale only Speex's copy. Keep the actual rendered PCM
        # for path estimation, and saturate before casting back to int16.
        if speaker != SILENCE:
            samples = np.frombuffer(speaker, dtype="<i2").astype(np.int32)
            speaker = np.clip(samples * 3, -32768, 32767).astype("<i2").tobytes()
        self.lib.speex_echo_cancellation(self.state, mic, speaker, self.output)
        return self.output.raw

    def reset(self):
        self.lib.speex_echo_state_reset(self.state)

    def close(self):
        self.lib.speex_echo_state_destroy(self.state)


def rms(data):
    samples = memoryview(data).cast("h")
    return math.sqrt(sum(v * v for v in samples) / max(1, len(samples)))


def residual(mic, reference):
    """Estimate near-end energy after subtracting four correlated speaker paths."""
    near = np.frombuffer(mic, dtype="<i2").astype(np.float32)
    far = np.frombuffer(reference, dtype="<i2").astype(np.float32)
    # Normalise correlations by energy to track both gain and playback delay.
    power = np.empty(len(far)+1, dtype=np.float64)
    power[0] = 0
    np.cumsum(far * far, dtype=np.float64, out=power[1:])
    n = len(near)
    weights = np.maximum(power[n:]-power[:-n], n*100**2)
    for _ in range(4):
        if len(far) >= 3000:
            # Score every lag using one in four samples, including all
            # phases. Refit the winning lag at full resolution on the ARM.
            corr = np.empty(len(weights), dtype=np.float32)
            for phase in range(4):
                slots = corr[phase::4]
                slots[:] = np.correlate(far[phase::4], near[::4], "valid")[:len(slots)]
        else:
            corr = np.correlate(far, near, "valid")
        lag = int(np.argmax(corr*corr/weights))
        if len(far) >= 3000:
            lo, hi = max(0, lag-5), min(len(weights), lag+6)
            exact = np.correlate(far[lo:hi+n-1], near, "valid")
            lag = lo + int(np.argmax(exact*exact/weights[lo:hi]))
        dot = float(near @ far[lag:lag+n])
        # Speaker gain, mic AGC and enclosure coupling can yield a larger
        # echo than the reference PCM. Allow amplification only on a strong
        # normalized match. A chance match must not erase a nearby user.
        explained = dot*dot / (weights[lag] * max(1., float(near @ near)))
        cap = 16. if explained >= .45 else 1.
        scale = min(cap, max(-cap, dot/weights[lag]))
        near -= scale * far[lag:lag+n]
    return near


def residual_level(mic, reference):
    x = residual(mic, reference)
    return math.sqrt(float(x @ x)/len(x))


def fast_echo_fraction(mic, reference, passes=2):
    """Sub-millisecond 4-phase decimated echo correlation over up to 350 ms."""
    near = np.frombuffer(mic, dtype="<i2")[::4].astype(np.float32).copy()
    far_full = np.frombuffer(reference, dtype="<i2").astype(np.float32)
    orig_p = float(near @ near)
    m = len(near)
    if orig_p < 1. or m == 0 or len(far_full) < m * 4:
        return 1., 0.
    views = []
    for phase in range(4):
        f = far_full[phase::4]
        if len(f) < m:
            continue
        pw = np.empty(len(f) + 1, dtype=np.float64)
        pw[0] = 0.
        np.cumsum(f * f, dtype=np.float64, out=pw[1:])
        w = np.maximum(pw[m:] - pw[:-m], m * 100. ** 2)
        views.append((f, w))
    for _ in range(passes):
        best_val = -1.
        best_f = None
        best_lag = 0
        best_w = 1.
        for f, w in views:
            corr = np.correlate(f, near, "valid")
            scores = (corr * corr) / w
            idx = int(np.argmax(scores))
            v = float(scores[idx])
            if v > best_val:
                best_val, best_f, best_lag, best_w = v, f, idx, float(w[idx])
        if best_f is None:
            break
        seg = best_f[best_lag:best_lag + m]
        dot = float(near @ seg)
        explained = dot * dot / (best_w * max(1., float(near @ near)))
        cap = 16. if explained >= .35 else 1.
        near -= min(cap, max(-cap, dot / best_w)) * seg
    rem = float(near @ near)
    return rem / orig_p, math.sqrt(rem / m)


def pitch_score(window, threshold):
    """Look for repeated pitch periods over 40 ms, ignoring short metallic rings."""
    power = float(window @ window)
    if power < len(window)*threshold*threshold:
        return 0.
    # Include the higher pitches when searching for the strongest peak, so
    # that a whistling tap cannot pass via a lower-frequency subharmonic.
    ac = np.correlate(window, window, mode="full")[len(window)-1+25:len(window)+200]
    offset = int(np.argmax(ac))
    return float(ac[offset])/power if offset+25 >= 42 else 0.


def suppress_bands(mic, estimate, filtered):
    """Apply a soft residual echo mask in 20 bands to the Speex output."""
    # 320 samples / 20 ms. Pool groups of eight FFT bins to avoid
    # aggressively notching individual harmonics of the user's voice.
    def energy(signal):
        bins = np.fft.rfft(signal)[1:]
        return np.sum(np.abs(bins.reshape(20, 8))**2, axis=1)
    ratio = energy(estimate) / np.maximum(energy(mic), 1.e7)
    weights = np.sqrt(np.clip(1. - .95 * ratio, .09, 1.))
    spectrum = np.fft.rfft(filtered)
    spectrum[1:] *= np.repeat(weights, 8)
    return np.fft.irfft(spectrum)


class VoiceGate:
    """Classify the near voice before attenuation. Produce 20 ms of uplink at a time."""

    def __init__(self, webrtc=False, subband=False):
        self.webrtc = bool(webrtc)
        self.subband = bool(subband)
        self.floor = 150.
        self.reset()

    def reset(self):
        hist_len = 35 if self.webrtc else 25
        self.history = deque([bytes(320)]*hist_len, maxlen=hist_len)
        self.recent = bytearray()
        self.filtered = bytearray()
        self.evidence = deque(maxlen=8)
        self.voiced = deque(maxlen=8)
        self.soft = deque(maxlen=7)
        self.independent = deque(maxlen=8)
        self.quick = deque(maxlen=3)
        self.harmonics = deque(maxlen=4)
        self.previous = np.zeros(320, dtype=np.float32)
        self.output = b""
        self.gain = 1.
        self.active = 0
        self.last_fraction = 1.
        self.last_clean_rms = 0.
        self.last_ref_active = False
        self.last_clip = 0.
        self.last_ref_rms = 0.
        self.last_delay_ms = 0.
        self.last_env_snr = 10.

    def reset_votes(self):
        # Keep the acoustic history and gain ramp across reply boundaries.
        self.evidence.clear()
        self.voiced.clear()
        self.soft.clear()
        self.independent.clear()
        self.quick.clear()
        self.harmonics.clear()
        self.previous.fill(0)

    def push(self, part, ref, playing, filtered=None, duck=True, paused=False, echo=None):
        self.history.append(ref)
        self.recent.extend(part)
        self.filtered.extend(filtered if filtered is not None else part)
        self.output = b""
        if len(self.recent) < 640:
            return False

        triggered = False
        filtered_bytes = bytes(self.filtered)
        data = np.frombuffer(filtered_bytes, dtype="<i2").astype(np.float32)
        gain = 1.
        if self.subband and echo is not None:
            level = rms(filtered_bytes)
            ref_act = bool(getattr(echo, "ref_active", False))
            locked = bool(getattr(echo, "locked", False))
            excess = float(getattr(echo, "excess_ratio", 1.0))
            env_snr = float(getattr(echo, "env_snr", 10.0))
            self.last_ref_active = ref_act
            self.last_delay_ms = float(getattr(echo, "delay_ms", 0.0))
            self.last_env_snr = env_snr
            self.last_clean_rms = level
            self.last_ref_rms = rms(ref) if ref_act else 0.
            if paused:
                self.previous = data
                self.last_fraction = 1.
                self.last_clip = 0.
                gain = 1.
            elif playing:
                self.active += 1
                mic = np.frombuffer(bytes(self.recent), dtype="<i2").astype(np.float32)
                self.last_clip = float(np.mean(np.abs(mic) >= 30000.))
                # Block Phase 1 barge-in until envelope delay has locked and mic exceeds
                # the learned subband echo envelope.
                if ref_act and (not locked or env_snr < 1.45):
                    fraction = 0.
                else:
                    fraction = excess if ref_act else 1.
                self.last_fraction = fraction
                threshold = max(650., 3.4 * self.floor)
                strong = False
                pitched = False
                if level >= max(450., 2.2 * self.floor):
                    vr = _voice_ratio(data)
                    window = np.concatenate((self.previous, data))
                    score = pitch_score(window, max(220., 1.5 * self.floor))
                    pitched = score >= .46 and vr >= .52
                    strong = (not ref_act or fraction >= .28) and level >= threshold and pitched
                    self.evidence.append(strong)
                    self.voiced.append(strong and float(window @ window) > len(window) * threshold**2)
                    self.quick.append((not ref_act or fraction >= .28) and level >= max(550., 2.8 * self.floor))
                    self.harmonics.append(pitched)
                    triggered = bool(strong and sum(self.evidence) >= 3 and sum(self.voiced) >= 2)
                else:
                    self.evidence.append(False)
                    self.voiced.append(False)
                    self.quick.append(False)
                    self.harmonics.append(False)
                self.previous = data
                if duck:
                    # Match official map_omni_cam2 uplink ducking (0.20 locked, 0.10
                    # deep-duck before lock, 1.5 s post-playback tail) so O5 never
                    # hears its own echo tail, while lifting to 1.0 on real near speech.
                    if ref_act:
                        if not locked:
                            gain = .10
                        elif strong or triggered or (excess >= .25 and env_snr >= 1.50 and pitched):
                            gain = 1.
                        else:
                            gain = .20
                    else:
                        if level >= max(550., 2.8 * self.floor) and pitched:
                            gain = 1.
                        else:
                            gain = .20
            else:
                self.active = 0
                self.reset_votes()
                self.last_fraction = 1.
                self.last_clip = 0.
                self.floor = .99 * self.floor + .01 * min(level, 750)
        elif self.webrtc:
            self.last_ref_active = any(block != SILENCE for block in self.history)
            if paused:
                self.previous = data
                self.last_fraction = 1.
                self.last_clean_rms = rms(filtered_bytes)
                self.last_clip = 0.
                self.last_ref_rms = 0.
                gain = 1.
            elif playing:
                self.active += 1
                level = rms(filtered_bytes)
                threshold = max(650., 3.4 * self.floor)
                strong = False
                if level >= max(450., 2.2 * self.floor):
                    mic = np.frombuffer(bytes(self.recent), dtype="<i2").astype(np.float32)
                    self.last_clip = float(np.mean(np.abs(mic) >= 30000.))
                    if self.last_ref_active:
                        ref_bytes = b"".join(self.history)
                        fraction, clean_rms = fast_echo_fraction(self.recent, ref_bytes)
                        self.last_ref_rms = rms(ref_bytes[-1280:])
                    else:
                        fraction, clean_rms = 1., level
                        self.last_ref_rms = 0.
                    vr = _voice_ratio(data)
                    window = np.concatenate((self.previous, data))
                    score = pitch_score(window, max(220., 1.5 * self.floor))
                    pitched = score >= .46 and vr >= .52
                    min_frac = .45 if (self.last_ref_active and self.last_clip >= .03) else .28
                    independent = (not self.last_ref_active) or (
                        fraction >= min_frac and clean_rms >= threshold * .75)
                    strong = independent and level >= threshold and pitched
                    self.evidence.append(strong)
                    self.voiced.append(strong and float(window @ window) > len(window) * threshold**2)
                    self.quick.append(independent and level >= max(550., 2.8 * self.floor))
                    self.harmonics.append(pitched)
                    triggered = bool(strong and sum(self.evidence) >= 3 and sum(self.voiced) >= 2)
                else:
                    fraction = 0. if self.last_ref_active else 1.
                    clean_rms = level
                    self.last_clip = 0.
                    self.last_ref_rms = 0.
                    self.evidence.append(False)
                    self.voiced.append(False)
                    self.quick.append(False)
                    self.harmonics.append(False)
                self.previous = data
                self.last_fraction = fraction
                self.last_clean_rms = clean_rms
                if duck and self.last_ref_active:
                    if strong or triggered or (fraction >= .28 and sum(self.evidence) >= 2):
                        gain = 1.
                    else:
                        gain = .08
            else:
                self.active = 0
                self.reset_votes()
                self.last_fraction = 1.
                self.last_clean_rms = rms(filtered_bytes)
                self.last_clip = 0.
                self.last_ref_rms = 0.
                self.floor = .99 * self.floor + .01 * min(rms(filtered_bytes), 750)
        elif playing:
            self.active += 1
            self.last_ref_active = any(block != SILENCE for block in self.history)
            # Fit the strongest paths at any lag from 0 to 230 ms.
            # Use the actual post-write reference, including pauses and drops.
            mic = np.frombuffer(bytes(self.recent), dtype="<i2").astype(np.float32)
            clean = residual(self.recent, b"".join(self.history))
            threshold = max(530, 2*self.floor)
            remaining = float(clean @ clean)
            mic_power = max(1., float(mic @ mic))
            fraction = remaining / mic_power
            self.last_fraction = fraction
            self.last_clean_rms = math.sqrt(remaining / len(clean))
            strong = (remaining > len(clean)*threshold**2 and fraction > .17 and
                      float(data @ data) > len(data)*(.80*threshold)**2)
            self.evidence.append(strong)
            window = np.concatenate((self.previous, clean))
            score = pitch_score(window, threshold*.61)
            pitched = score > .42
            self.voiced.append(pitched and float(window @ window) > len(window)*threshold**2)
            self.soft.append(pitched and fraction > .38 and remaining > len(clean)*(.60*threshold)**2)
            self.previous = clean
            # A noisy onset can start recognition. Require repeated pitch
            # evidence for any actual gain change.
            enough = fraction > .22 and remaining > len(clean)*(.58*threshold)**2
            self.quick.append(enough and (pitched or fraction > .60))
            self.harmonics.append(enough and score > .50)
            sustained = sum(self.soft) >= (6 if duck else 5)
            candidate = (sum(self.evidence) >= 4 and sum(self.voiced) >= 3) or sustained
            # Strong sound and pitch can come from different frames of a
            # distorted echo. Require both on at least two near-end frames,
            # including one in the most recent 40 ms.
            self.independent.append(pitched and fraction >= .32 and
                                    remaining > len(clean)*(.65*threshold)**2)
            triggered = (candidate and sum(self.independent) >= 2 and
                         (self.independent[-1] or self.independent[-2]))
            if not paused and fraction < .90:
                data = suppress_bands(mic, mic-clean, data)
            if duck and not paused and any(block != SILENCE for block in self.history):
                if strong or sum(self.evidence) >= 2 or sum(self.soft) >= 2:
                    # Reduce attenuation when the residual dominates the mic
                    # and survives both echo filters. Never flush playback.
                    power = float(data @ data)
                    confidence = min(fraction, power / mic_power)
                    boost = min(1., max(0., (confidence - .26) / .49))
                    gain = .18 + .62 * boost
                else:
                    gain = .10 if self.active <= 5 or fraction < .25 else .22
        else:
            self.active = 0
            self.reset_votes()
            self.last_fraction = 1.
            self.last_clean_rms = rms(self.recent)
            self.last_ref_active = False
            self.floor = .99*self.floor + .01*min(rms(self.recent), 750)
        if gain != self.gain:
            data[:80] *= np.linspace(self.gain, gain, 80, dtype=np.float32)
            data[80:] *= gain
            self.gain = gain
        elif gain != 1.:
            data *= gain
        self.output = np.clip(data, -32768, 32767).astype("<i2").tobytes()
        self.recent.clear()
        self.filtered.clear()
        return triggered


SILENCE = bytes(320)


class DuplexFilter:
    """One continuous AEC state per call. Both clocks deliver 10 ms of 16 kHz PCM16."""
    def __init__(self, echo=None):
        self.echo = echo if echo is not None else (load_subband_echo() or Echo())
        self.aec_backend = getattr(self.echo, "name", "speex")
        self.gate = VoiceGate(webrtc=(self.aec_backend == "webrtc"),
                              subband=(self.aec_backend == "subband"))
        self.clean = bytearray()
        self._aec_buf = bytearray()
        self.last_aec_20ms = b""

    def feed(self, part, rendered, playing, duck=True, paused=False):
        # The actual PCM already includes the volume ramp. Inverting a fixed
        # gain after a level change would wrap int16 and corrupt the AEC.
        ref = rendered
        filtered = self.echo.clean(part, ref)
        self._aec_buf.extend(filtered)
        if len(self._aec_buf) >= 640:
            self.last_aec_20ms = bytes(self._aec_buf[:640])
            del self._aec_buf[:640]
        else:
            self.last_aec_20ms = b""
        trigger = self.gate.push(part, ref, playing, filtered, duck, paused=paused, echo=self.echo)
        self.clean.extend(self.gate.output)
        packet = None
        if len(self.clean) == 1280:
            packet = bytes(self.clean)
            self.clean.clear()
        return packet, trigger

    def close(self):
        self.echo.close()


class Duplex:
    """Separate ADC and DAC workers, with a bounded, pausable, interruptible playout queue."""
    MAX_BLOCKS = 32  # 40 ms per packet (1.28 s absorbs brief pause windows without drops)

    def __init__(self, on_packet):
        self.on_packet = on_packet
        self.running = threading.Event()
        self.speaker = deque()
        self.references = deque(maxlen=100)
        self.ref_active = False
        self.lock = threading.Condition()
        self.epoch = 0
        self.volume = DEFAULT_VOLUME
        self.underruns = self.gaps = self.late = self.ref_misses = self.max_lag_ms = 0
        self.in_reply = False
        self.reply_turn = 0
        self.barge = BargeController(enabled=False)
        self.aec_backend = ""
        self._echo = None
        self.suppress_db = 0.
        self.g_med = 0.
        self.delay_ms = 0.
        self.level = self.packets = self.played = self.candidate_frames = self.dropped = 0
        self.error = None
        self.last_play = 0
        self.thread = threading.Thread(target=self._pump, daemon=True)
        self.writer = threading.Thread(target=self._output, daemon=True)

    def set_barge(self, enabled):
        self.barge.set_enabled(enabled)

    def enable_barge(self):
        self.barge.set_enabled(True)

    def is_paused(self, turn=0):
        return self.barge.is_paused(turn)

    def drain_barge_events(self):
        return self.barge.drain_events()

    def start(self):
        self.running.set()
        self.writer.start()
        self.thread.start()

    def close(self):
        self.running.clear()
        self.flush()
        for thread in (self.writer, self.thread):
            if thread.ident is not None:
                thread.join(2)
        self.barge.close()
        if self.writer.is_alive() or self.thread.is_alive():
            raise TimeoutError("PCM close")
        self.references.clear()
        if self.thread.ident is not None:
            print("CoNest PCM", "played_ms", self.played * 10, "dropped_ms", self.dropped * 40,
                  "underruns", self.underruns, "late", self.late, "gaps", self.gaps,
                  "ref_misses", self.ref_misses, "max_lag_ms", self.max_lag_ms,
                  "suppress_db", round(self.suppress_db, 1), "g_med", round(self.g_med, 2),
                  "d_ms", round(self.delay_ms), "candidate_frames", self.candidate_frames,
                  "aec", self.aec_backend or "none", flush=True)

    def play(self, data):
        if len(data) != 1280:
            return
        with self.lock:
            if not self.running.is_set():
                return
            while len(self.speaker) >= self.MAX_BLOCKS:
                self.speaker.popleft()
                self.dropped += 1
            self.speaker.append(data)
            self.lock.notify()

    def flush(self):
        with self.lock:
            self.epoch += 1
            self.speaker.clear()
            self.references.clear()
            self.ref_active = False
            self.last_play = min(self.last_play, time.monotonic())
            self.barge.reset_turn()
            echo = self._echo
            self.lock.notify_all()
        if echo is not None and hasattr(echo, "reset"):
            echo.reset()

    def _output(self):
        # Feed aplay full 40 ms packets. Keep 40-80 ms ahead of the DAC and
        # clock silence over jitter, sentence gaps, and tentative barge pauses.
        try:
            os.nice(-5)
        except Exception:
            pass
        player = Speaker(duplex=True)
        epoch = failures = 0
        cursor = priming = 0.
        bursting = False
        try:
            while self.running.is_set():
                with self.lock:
                    now = time.monotonic()
                    lead = .040
                    if epoch != self.epoch:
                        epoch = self.epoch
                        block = None
                    elif not cursor and not self.speaker:
                        self.lock.wait(.1)
                        continue
                    elif cursor > now+lead:
                        self.lock.wait(cursor-now-lead)
                        continue
                    else:
                        paused = self.barge.blocks_playout(self.reply_turn)
                        if not paused and self.speaker and not bursting:
                            if not priming:
                                priming = now+.08
                            if len(self.speaker) >= 2 or not self.in_reply or now >= priming:
                                bursting = True
                                priming = 0.
                            elif not cursor:
                                self.lock.wait(priming-now)
                                continue
                        real = bool(not paused and self.speaker and bursting)
                        block = self.speaker.popleft() if real else SILENT_PACKET
                        if paused:
                            bursting = False
                            priming = 0.
                        elif not real and bursting:
                            if self.in_reply:
                                self.gaps += 1
                            bursting = False
                if block is None:
                    player.reset()
                    cursor = priming = 0.
                    bursting = False
                    continue
                if epoch != self.epoch or not self.running.is_set():
                    continue
                try:
                    player.volume = self.volume
                    player.play(block)
                except (BufferError, BrokenPipeError, BlockingIOError):
                    self.dropped += int(real)
                    failures += 1
                    if failures >= 3:
                        raise
                    player.reset()
                    cursor = 0.
                    continue
                failures = 0
                now = time.monotonic()
                if cursor and cursor < now-.005:
                    self.late += 1
                cursor = max(cursor, now)
                with self.lock:
                    if self.epoch != epoch:
                        continue
                    echo = self._echo
                    ref_start = cursor - .04
                    for i in range(4):
                        ref = player.rendered[i*320:(i+1)*320]
                        self.references.append((ref_start + i*.01, ref))
                    cursor += .04
                    if real:
                        self.last_play = cursor
                        self.played += 4
                if echo is not None and hasattr(echo, "push_far"):
                    echo.push_far(player.rendered)
        except Exception as e:
            self.error = type(e).__name__
        finally:
            player.reset()
            self.underruns = player.underruns

    def _reference(self, at):
        with self.lock:
            # Keep far reference tightly synced to capture time (+-25 ms) so
            # delayed queue backlog never turns causal playback delay negative.
            while self.references and self.references[0][0] < at-.025:
                self.references.popleft()
            if self.references and self.references[0][0] <= at+(.015 if self.ref_active else .005):
                self.ref_active = True
                return self.references.popleft()[1]
            self.ref_active = False
        return SILENCE

    def _pump(self):
        try:
            os.nice(-5)
        except Exception:
            pass
        dsp = mic = None
        try:
            from maix import audio
            dsp = DuplexFilter()
            self.aec_backend = dsp.aec_backend
            with self.lock:
                self._echo = dsp.echo
            diagnostic("aec", backend=self.aec_backend)
            mic = audio.Recorder(sample_rate=16000, channel=1, block=False)
            if mic.sample_rate() != 16000:
                raise RuntimeError("Unsupported PCM rate")
            raw = bytearray()
            received = time.monotonic()
            while self.running.is_set():
                if len(raw) < 320:
                    chunk = mic.record()
                    if chunk:
                        raw.extend(chunk)
                        received = time.monotonic()
                    if len(raw) < 320:
                        if time.monotonic()-received > 3.:
                            raise TimeoutError("No microphone data")
                        time.sleep(.002)
                        continue
                part = bytes(raw[:320])
                del raw[:320]
                at = received-len(raw)/32000
                lag_ms = max(0., (time.monotonic() - at) * 1000.)
                if lag_ms > self.max_lag_ms:
                    self.max_lag_ms = int(lag_ms)
                age = at-self.last_play
                # O5 sometimes pauses for a few hundred ms between TTS units.
                # Keep listening for a correction across the pause, but lift
                # the attenuation once the speaker tail has drained.
                in_gap = self.in_reply and age < 1.4
                direct_far = bool(getattr(dsp.echo, "direct_far", False))
                ref = SILENCE if direct_far else self._reference(at)
                turn = self.reply_turn
                paused = self.barge.blocks_playout(turn)
                if not direct_far and self.in_reply and not paused and age < .20 and ref == SILENCE:
                    self.ref_misses += 1
                tail = 1.5 if dsp.aec_backend == "subband" else .32
                packet, voiced = dsp.feed(part, ref, age < tail or in_gap,
                                          duck=(age < tail and not paused), paused=paused)
                if dsp.last_aec_20ms:
                    gate = dsp.gate
                    near = bool(voiced or (gate.quick and gate.quick[-1] and
                                           gate.harmonics and gate.harmonics[-1]))
                    self.barge.observe(turn, at, self.last_play, dsp.last_aec_20ms,
                                       near, gate.floor, dsp.aec_backend in ("webrtc", "subband"),
                                       fraction=gate.last_fraction,
                                       clean_rms=gate.last_clean_rms,
                                       ref_active=gate.last_ref_active,
                                       mic_clip=gate.last_clip,
                                       lag_ms=lag_ms,
                                       ref_rms=gate.last_ref_rms,
                                       backend=dsp.aec_backend,
                                       delay_ms=gate.last_delay_ms,
                                       env_snr=gate.last_env_snr)
                # The capture thread cannot flush playout or send a cut.
                if voiced:
                    self.candidate_frames += 1
                if packet and self.running.is_set():
                    self.level = int(rms(packet))
                    self.packets += 1
                    self.on_packet(packet)
        except Exception as e:
            self.error = type(e).__name__
        finally:
            if mic:
                mic.reset(False)
            if dsp:
                with self.lock:
                    self._echo = None
                self.suppress_db = float(getattr(dsp.echo, "suppress_db", 0.0))
                if hasattr(dsp.echo, "G"):
                    self.g_med = float(np.median(dsp.echo.G))
                self.delay_ms = float(getattr(dsp.echo, "delay_ms", 0.0))
                dsp.close()


class Camera:
    def __init__(self, width=640, height=480):
        from maix import camera
        self.cam = camera.Camera(width, height, fps=15)
        self.img = None
        self.reads = 0

    def read(self):
        # Blocking read holds the Python GIL on MaixPy 4.12.6, starving audio.
        frame = self.cam.read(False)
        if frame is None:
            return None
        self.img = frame
        self.reads += 1
        return self.img

    def video_jpeg(self):
        return self.img.resize(416, 312).to_jpeg(72).to_bytes()

    def jpeg(self):
        return self.img.to_jpeg(85).to_bytes()

    def close(self):
        self.img = None
        if self.cam:
            self.cam.close()
            self.cam = None


def chime():
    """Short, soft, fixed local timer sound."""
    from array import array
    player = Speaker()
    try:
        for hz in (659, 880):
            tone = array("h", (int(2500 * math.sin(2 * math.pi * hz * i / 16000) *
                                       math.sin(math.pi * i / 3200)) for i in range(3200))).tobytes()
            for i in range(0, len(tone), 1280):
                player.play(tone[i:i+1280])
                time.sleep(.04)
        time.sleep(.22)
    finally:
        player.reset()
