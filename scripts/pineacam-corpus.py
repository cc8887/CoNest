"""Prepare 50 five-second public video cases. No audio or private data."""
from pathlib import Path
import subprocess
import sys
import hashlib
import json
from zipfile import ZipFile, ZIP_DEFLATED

RECIPE = Path(__file__).with_suffix(".json")
ROOT = RECIPE.resolve().parents[1] / ".artifacts/pineacam"
DEST = ROOT/"fixtures"/"corpus"
PUBLIC = ROOT/"public"


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def prepare():
    manifest = json.loads(RECIPE.read_text(encoding="utf8"))
    noises = json.loads(RECIPE.with_name("pineacam-noise.json").read_text(encoding="ascii"))
    DEST.mkdir(parents=True, exist_ok=True)
    PUBLIC.mkdir(exist_ok=True)
    files, used = {}, set()
    # Keep sound effects outside the online fixture directory.
    local = ROOT/"noise"
    local.mkdir(exist_ok=True)
    for name, info in noises.items():
        clip = PUBLIC/Path(info["path"]).name
        if not clip.exists():
            subprocess.run(["curl","-fsSL","--max-time","120","--retry","2","-A",
                            "CoNest-PineaCAM-Research/0.2 (https://github.com/cc8887/CoNest)",
                            "-o",str(clip),"https://upload.wikimedia.org/wikipedia/commons/"+info["path"]],check=True)
        if digest(clip) != info["sha256"]:
            raise ValueError("Sound changed " + name)
        subprocess.run(["ffmpeg","-v","error","-y","-i",str(clip),"-vn","-t","40",
                        "-ar","16000","-ac","1","-c:a","pcm_s16le",str(local/(name+".wav"))],check=True)
    if sys.argv[1:] == ["--noise-only"]:
        return
    for key, info in manifest["sources"].items():
        source = PUBLIC / (key+".webm")
        if not source.exists():
            tmp = source.with_suffix(".part")
            subprocess.run(["curl", "-fsSL", "--max-time", "180", "--retry", "2", "-A",
                            "CoNest-PineaCAM-Research/0.2 (https://github.com/cc8887/CoNest)",
                            "-o", str(tmp), "https://upload.wikimedia.org/wikipedia/commons/"+info["path"]], check=True)
            if digest(tmp) != info["sha256"]:
                raise ValueError("Unverified download " + key)
            tmp.replace(source)
        if digest(source) != info["sha256"]:
            raise ValueError("Source changed " + key)
    for case in manifest["cases"]:
        key, start, clip = case["source"], case["start"], case["id"]
        for t in range(start, start+5):
            if (key,t) in used:
                raise ValueError("Overlapping clips")
            used.add((key,t))
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-threads", "3", "-ss", str(start),
                        "-i", str(PUBLIC/(key+".webm")), "-an", "-t", "5", "-vf",
                        "fps=5,scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2",
                        "-q:v", "4", "-start_number", "0", str(DEST/(clip+"-%02d.jpg"))], check=True)
        for i in range(25):
            name = f"{clip}-{i:02d}.jpg"
            files[name] = digest(DEST/name)
        print(clip, key, start, flush=True)
    if len(files) != 1250:
        raise ValueError("Unexpected frame count")
    (DEST/"frames.json").write_text(json.dumps(files, indent=2), encoding="ascii")
    manifest_path = ROOT / "CoNest-scenes-50.zip"
    with ZipFile(manifest_path, "w", ZIP_DEFLATED, compresslevel=2) as z:
        z.write(RECIPE, RECIPE.name)
        z.write(RECIPE.with_name("pineacam-noise.json"),"pineacam-noise.json")
        for name in noises:
            z.write(local/(name+".wav"),"noise/"+name+".wav")
        z.write(RECIPE.resolve().parents[1]/"pineacam-client/SOURCES.md", "SOURCES.md")
        for name in ["frames.json", *files]:
            z.write(DEST/name, "corpus/"+name)
    print("Verified",len(files),"frames",manifest_path.stat().st_size,"bytes")


if __name__ == "__main__":
    prepare()
