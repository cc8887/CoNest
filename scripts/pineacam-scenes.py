"""Fetch two pinned CC BY clips for evaluation, strip audio and prepare timed inputs."""
import hashlib
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1] / ".artifacts" / "pineacam"
SOURCES = [
    # Gastronomic • How to cut a carrot • Creative Commons Attribution 3.0
    ("carrot", "f/f2/How_to_cut_a_carrot.webm", 65,
     "0b633f1f334a54d8e32d6c76309e9a96321079b9e8720417a28cfec0793b9038"),
    # Washington Square News • Pan-fried Squashed Potatoes with Sunny Side Up Egg • CC BY 3.0
    ("pan", "9/9d/Pan-fried_Squashed_Potatoes_with_Sunny_Side_Up_Egg.webm", 165,
     "a5ce7327632d02d2994d84096bc802c1c8bda1a6c5d2d94518df2fdb4ccc851f"),
]


def prepare():
    public = ROOT / "public"
    public.mkdir(parents=True, exist_ok=True)
    dest = ROOT / "fixtures"
    dest.mkdir(exist_ok=True)
    for label, path, start, expected in SOURCES:
        source = public / (label + ".webm")
        if not source.exists():
            subprocess.run(["curl", "-fSL", "--max-time", "180", "-A",
                            "CoNest-PineaCAM-Research/0.1 (https://github.com/cc8887/CoNest)",
                            "-o", str(source), "https://upload.wikimedia.org/wikipedia/commons/"+path], check=True)
        if hashlib.sha256(source.read_bytes()).hexdigest() != expected:
            raise ValueError("The source video has changed: " + label)
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", str(start), "-i", str(source),
                        "-an", "-t", "18", "-vf", "fps=5,scale=640:360,pad=640:480:0:60",
                        "-q:v", "3", "-start_number", "0", str(dest/(label+"-%03d.jpg"))], check=True)
        print(label, len(list(dest.glob(label+"-???.jpg"))), "frames")


if __name__ == "__main__":
    prepare()
