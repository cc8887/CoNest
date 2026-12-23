"""Turn a board's *controlled* replays into an annotated trace, preserving elapsed time.

Needs Python 3, Pillow, NumPy, ffmpeg and a Chinese font. Never reads the desktop,
a camera, the microphone, an SSH token or a MAP key. Supply only replay.py outputs.
"""
import argparse
from functools import lru_cache
from pathlib import Path
import json
import wave
import subprocess
import numpy as np
from PIL import Image, ImageFont, ImageDraw

PROMPTS = {
    "ask": "请告诉我，画面上的商品全名和编号分别是什么？",
    "ask_long": "请先读出这包食品的全名和编号，再用三句话描述包装的外观。",
    "ask2": "停，换成现在这包，只念新的四位编号。",
    "short": "请只回答四个字，测试成功。",
    "ask3": "再换一包，报出现在的编号。",
    "scene": "请用一句话说，画面里正在处理什么食材，做什么动作？",
    "action": "画面又变了。请告诉我现在看到的物品和动作。",
    "change": "画面变了，请只说这一次往锅里放了什么。",
}
ROOT = Path(__file__).resolve().parents[1] / ".artifacts/pineacam"
DARK, CARD, LIGHT, DIM, GREEN, ORANGE = "#08191E", "#102B31", "#F0F6F3", "#AACAC7", "#90EDC6", "#FFDA93"


def pcmtrack(folder, events, length):
    data = np.zeros(length * 16, dtype=np.float32)
    questions = np.zeros_like(data)
    output = np.fromfile(folder / "answer.pcm", dtype="<i2")
    cursor = i = 0
    spans = {}
    for event in events:
        kind, now = event["kind"], event["ms"] * 16
        if kind == "say":
            with wave.open(str(ROOT / "fixtures" / (event["name"] + ".wav")), "rb") as stream:
                assert stream.getframerate() == 16000 and stream.getnchannels() == 1
                samples = np.frombuffer(stream.readframes(stream.getnframes()), dtype="<i2").astype(float)
                samples *= 17000 / max(1, np.max(np.abs(samples)))
                questions[now:now+len(samples)] += samples
        if kind == "flush":
            data[now:cursor] = 0
            cursor = now
        if kind == "play":
            packet = output[i:i+640].astype(float)
            assert len(packet) == 640
            i += 640
            if cursor < now-1280:
                cursor = now
            if event["peak"] > 320:
                span = spans.setdefault(event["turn"], [event["ms"], event["ms"]])
                span[1] = event["ms"]+40
            data[cursor:cursor+640] += packet*1.15
            cursor += 640
    assert i == len(output)
    return np.clip(data+questions, -31000, 31000).astype("<i2"), spans


def board_replay(folder, events, audio, target):
    """A separate offline trace uses only the panel screenshots and explicitly synthetic mix."""
    target.mkdir(parents=True, exist_ok=True)
    (target/"track.pcm").write_bytes((audio.astype(float)*.75).astype("<i2").tobytes())
    frames = []
    for event in events:
        if event["kind"] == "screen":
            name = "%04d.jpg" % event["frame"]
            frames.append([event["ms"], name])
            (target/name).write_bytes((folder/name).read_bytes())
    (target/"frames.json").write_text(json.dumps(frames))


def read_case(case):
    folder = ROOT / case["dir"]
    events = json.loads((folder / "events.json").read_text(encoding="utf-8"))
    length = (events[-1]["ms"]//100+1)*100 + (3000 if not case.get("answers") else 500)
    audio, spans = pcmtrack(folder, events, length)
    if case.get("board"):
        board_replay(folder, events, audio, ROOT / "playback" / case["board"])
    frames = [(e["ms"], e["frame"]) for e in events if e["kind"] == "screen"]
    notes = []
    for e in events:
        if e["kind"] == "say":
            first, end = spans[e["turn"]]
            notes.append((e["ms"], PROMPTS[e["name"]], first, end,
                          case["answers"][e["turn"]-1], first-e["ms"]-e["last"]))
    print(case["dir"], "response delays (ms)", [n[-1] for n in notes])
    return folder, length, audio, frames, notes, events


@lru_cache(maxsize=40)
def font(size, bold):
    return ImageFont.truetype(ARGS.bold if bold else ARGS.font, size)


@lru_cache(maxsize=3)
def screen(path):
    return Image.open(path).convert("RGB")


def draw_frame(case, sample, index, total, ms):
    folder, length, _, frames, notes, events = sample
    img = Image.new("RGB", (1280, 720), DARK)
    draw = ImageDraw.Draw(img)
    def text(x, y, value, size=24, color=LIGHT, bold=False, anchor="lm"):
        draw.text((x, y), str(value), font=font(size, bold), fill=color, anchor=anchor)

    def wrap(x, y, value, width, size, color):
        line = ""
        for char in value:
            if char not in "，。！？”、" and draw.textlength(line+char, font=font(size, False)) > width-14:
                text(x, y, line, size, color)
                line = ""
                y += size+10
            line += char
        text(x, y, line, size, color)

    text(43, 46, "CoNest", 30, GREEN, True)
    text(212, 46, "松果CAM   /   USB 真机演示", 24, LIGHT)
    text(1236, 46, "%02d   /   %02d" % (index, total), 23, DIM, True, "rm")
    draw.line((42, 85, 1236, 85), fill="#30525A", width=2)
    draw.rounded_rectangle((36, 111, 700, 615), 22, fill="#23454B")
    frame = next((n for t,n in reversed(frames) if t <= ms), frames[0][1])
    img.paste(screen(folder/("%04d.jpg"%frame)), (48, 123))
    draw.rounded_rectangle((727, 111, 1242, 615), 22, fill=CARD)
    text(760, 160, case["title"], 31, LIGHT, True)
    text(760, 208, case["model"], 21, GREEN)
    draw.line((759, 245, 1207, 245), fill="#34535B", width=1)
    if notes:
        active = [n for n in notes if n[0]<=ms]
        note = active[-1] if active else None
        text(760, 282, "合成提问", 21, ORANGE, True)
        wrap(760, 328, note[1] if note else "设备已配对，等待云会话就绪", 443, 24, LIGHT)
        text(760, 427, "云端回答", 21, GREEN, True)
        answer = note[4] if note and ms >= note[2] else "正在接收音视频…" if note else "等待提问"
        wrap(760, 472, answer, 443, 24, LIGHT if note and ms>=note[2] else DIM)
        metric = "相机与麦克风未接入本次回放"
        if note and ms>=note[2]:
            metric = "提问结束至板端有声包   %.2f 秒" % (note[-1]/1000)
        elif case.get("cut") and len(active)>1:
            stop = next((e for e in events if e["kind"] == "flush"), None)
            metric = "正在播报时插话" if stop and ms < stop["ms"] else "旧播放队列已清空，等待新回答"
        text(760, 575, metric, 20, DIM)
    else:
        outcome = next((e for e in events if e["kind"]=="result" and e["ms"]<=ms), None)
        text(760, 294, "只提交当前单张测试图", 24, ORANGE)
        text(760, 373, outcome["text"] if outcome else "等待识别…", 32, LIGHT, True)
        text(760, 474, "30 次换图回归", 23, GREEN)
        text(760, 523, "20 张可读图均正确，10 张遮挡图均拒答", 21, LIGHT)
        text(760, 573, "合成包装，不代表实物准确率", 20, DIM)
    text(42, 650, case["caption"], 20, DIM)
    text(1236, 650, "%04.1f s" % (ms / 1000), 21, LIGHT, True, "rm")
    draw.rounded_rectangle((42, 687, 1238, 693), 3, fill=CARD)
    draw.rounded_rectangle((42, 687, 42+int(1195*ms/length), 693), 3, fill=GREEN)
    return img


def credits():
    img = Image.new("RGB", (1280,720), DARK)
    d = ImageDraw.Draw(img)
    rows = [
        ("演示说明与公开视频来源", 38, GREEN),
        ("松果CAM 屏幕由板端程序逐帧记录，音轨按设备收发时间合成。", 26, LIGHT),
        ("输入使用预制普通话、公开实拍视频和测试包装。现场音视频未上传。", 26, LIGHT),
        ("延迟从合成语音最后有声点算到板端提交首个有声包，不含声学测量。", 24, DIM),
        ("How to cut a carrot   /   Gastronomic", 23, ORANGE),
        ("Pan-fried Squashed Potatoes with Sunny Side Up Egg   /   Washington Square News", 23, ORANGE),
        ("Wikimedia Commons   ·   CC BY 3.0   ·   creativecommons.org/licenses/by/3.0/", 23, DIM),
        ("原片已截取、静音和缩放，完整来源和测试方法见仓库验收记录。", 22, DIM),
    ]
    for i,(s,n,c) in enumerate(rows):
        d.text((62, 80+i*78), s, font=font(n,i==0), fill=c, anchor="lm")
    return img


def render():
    cases = json.loads(ARGS.manifest.read_text(encoding="utf-8-sig"))
    samples = [read_case(case) for case in cases]
    track = np.concatenate([x[2] for x in samples]+[np.zeros(96000, dtype="<i2")])
    wav = ROOT/"demo-mix.wav"
    with wave.open(str(wav), "wb") as f:
        f.setparams((1, 2, 16000, 0, "NONE", "NONE"))
        f.writeframes(track.tobytes())
    pipe = subprocess.Popen(["ffmpeg", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24",
                             "-s", "1280x720", "-r", "10", "-i", "-", "-i", str(wav), "-c:v", "libx264",
                             "-pix_fmt", "yuv420p", "-crf", "17", "-preset", "veryfast", "-c:a", "aac",
                             "-b:a", "96k", "-movflags", "+faststart", str(ARGS.output)], stdin=subprocess.PIPE)
    try:
        for i,(case,sample) in enumerate(zip(cases,samples)):
            for ms in range(0, sample[1], 100):
                pipe.stdin.write(draw_frame(case,sample,i+1,len(cases),ms).tobytes())
        end = credits().tobytes()
        for _ in range(60):
            pipe.stdin.write(end)
    finally:
        pipe.stdin.close()
        if pipe.wait(): raise RuntimeError("ffmpeg failed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--font", default="C:/Windows/Fonts/msyh.ttc")
    parser.add_argument("--bold", default="C:/Windows/Fonts/msyhbd.ttc")
    parser.add_argument("--output", type=Path, default=ROOT/"CoNest-PineaCAM.mp4")
    ARGS = parser.parse_args()
    render()
