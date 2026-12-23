"""Offline full-duplex speech preservation. No microphone, playback or network."""
from pathlib import Path
import wave
import numpy as np
from media import DuplexFilter
from speaker import Speaker


def voice(name):
    with wave.open(str(Path(__file__).parent / "fixtures" / (name + ".wav"))) as wav:
        assert (wav.getframerate(), wav.getsampwidth(), wav.getnchannels()) == (16000, 2, 1)
        return np.frombuffer(wav.readframes(wav.getnframes()), "<i2").astype(float)


def simulate(far, near):
    # Repeat with identical sound and noise, once without any user speech.
    rng = np.random.default_rng(686)
    block = 1280
    player = Speaker(duplex=True)
    raw = far.astype("<i2").tobytes()
    rendered = b"".join(player.transform(raw[i:i+block]) for i in range(0, len(raw), block))
    reference = np.frombuffer(rendered, "<i2").astype(float)
    taps = [(0, 1), (4, .54), (9, -.43), (16, .28), (24, -.26),
            (35, .22), (52, .17), (75, -.12)]
    echo = sum(level*np.pad(reference, ((27+ms)*16, 0))[:len(far)] for ms, level in taps)
    mic = near + 7200*np.tanh(echo*2.4/7200) + rng.normal(0., 65, len(far))
    mic = np.clip(mic, -32768, 32767).astype("<i2").tobytes()
    dsp = DuplexFilter()
    output = bytearray()
    try:
        for i in range(0, len(mic), 320):
            packet, _ = dsp.feed(mic[i:i+320], rendered[i:i+320], True)
            if packet:
                output.extend(packet)
    finally:
        dsp.close()
    assert len(output) == len(mic)
    return np.frombuffer(output, "<i2").astype(float)


def run():
    request = voice("switch_language")
    onset = 12800
    count = onset + (len(request)//640 + 1)*640
    far = voice("poem_far")[:count]
    near = np.zeros(count)
    near[onset:onset+len(request)] = .22*request
    echo = simulate(far, np.zeros(count))
    received = simulate(far, near)
    # Check the whole correction and the words following the pause request.
    for label, offset in (("whole", 0), ("tail", 16000)):
        span = slice(onset+offset, onset+36800)
        speech = near[span]
        gain = float(received[span] @ speech) / float(speech @ speech)
        leak = float(np.sqrt(np.mean(echo[span]**2)))
        print(label, "speech_gain", round(gain, 3), "echo_only_rms", round(leak, 1))
        assert gain > .38 and leak < 115


if __name__ == "__main__":
    run()
