"""Local-only, small signal speaker/microphone check. No files, sockets or voice recording."""
from array import array
import math
import statistics
import sys
import time
from media import Busy
from speaker import Speaker

CLOCK = time.monotonic
FREQ = 1000
SIN = tuple(math.sin(2*math.pi*FREQ*i/16000) for i in range(160))
COS = tuple(math.cos(2*math.pi*FREQ*i/16000) for i in range(160))
TEST = array("h", [int(1700*x) for x in SIN]).tobytes()


def level(samples):
    return round(math.hypot(sum(x*y for x,y in zip(samples, SIN)),
                            sum(x*y for x,y in zip(samples, COS)))/80, 1)


def one(mic, speaker, seconds):
    meter = []
    origin = CLOCK()
    next_packet = start = .38
    cut = None
    while CLOCK()-origin < start+seconds+.48:
        elapsed = CLOCK()-origin
        if elapsed > start+seconds and cut is None:
            cut = elapsed
            speaker.reset()
        if not cut and elapsed >= next_packet:
            speaker.play(TEST)
            next_packet += .01
        data = memoryview(mic.record()).cast('h')
        for offset in range(0, len(data)-159, 160):
            meter.append((elapsed, level(data[offset:offset+160])))
        time.sleep(.001)
    floor = statistics.median(v for t,v in meter if t < start)
    limit = max(25, 4*floor)
    signal = [t for t,v in meter if t > start and v >= limit]
    print("LOCAL", "base", floor, "tone", statistics.median(v for t,v in meter if cut-.25 < t < cut),
          "peak", max(v for t,v in meter), "hits",len(signal),flush=True)
    if len(signal) < 10 or not any(cut-.05 < t < cut for t in signal):
        return None
    first = min(signal)
    last = max(signal)
    result = (round(1000*(first-start)), round(1000*max(0,last+.01-cut)))
    print("ESTIMATE", result, flush=True)
    return result


def main():
    from maix import audio, display, image
    with Busy():
        screen = display.Display()
        img = image.Image(640,480)
        img.draw_string(30,100,"CoNest / Local audio check",image.COLOR_WHITE,1.6)
        img.draw_string(30,220,"MIC ON   NO UPLOAD",image.COLOR_GREEN,1.6)
        screen.show(img)
        mic = audio.Recorder(sample_rate=16000,channel=1,block=False)
        player = Speaker()
        try:
            for i in range(int(sys.argv[1]) if len(sys.argv)>1 else 2):
                one(mic, player, .74+(i%4)*.027)
        finally:
            player.reset()
            mic.reset(False)
            screen.close()


if __name__ == "__main__":
    main()
