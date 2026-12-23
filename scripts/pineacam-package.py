"""Build a runtime-only MaixPy application. No state or media from the development machine."""
import hashlib
from pathlib import Path
import re
from zipfile import ZipFile, ZIP_DEFLATED

REPO = Path(__file__).resolve().parents[1]
APP = REPO / "pineacam-client"
BASE = REPO / ".artifacts/pineacam"
FILES = ("app.yaml", "main.py", "media.py", "panel.py", "transport.py", "speaker.py", "barge.py", "icon.png")


def package():
    manifest = (APP / "app.yaml").read_text(encoding="utf8")
    version = re.search(r"^version: (\d+\.\d+\.\d+)$", manifest, re.M).group(1)
    if manifest.partition("files:\n")[2].splitlines() != ["  - " + f for f in FILES]:
        raise ValueError("Unexpected runtime files")
    BASE.mkdir(parents=True, exist_ok=True)
    target = BASE / ("CoNest-PineaCAM-" + version + ".zip")
    tmp = target.with_suffix(".partial")
    with ZipFile(tmp, "w", compression=ZIP_DEFLATED, compresslevel=6) as z:
        for name in FILES:
            path = APP / name
            if path.resolve() != path.absolute():
                raise ValueError("Unexpected link")
            body = path.read_bytes()
            if re.search(rb"sk-(?:live-)?[a-zA-Z0-9_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY", body):
                raise ValueError("Unexpected credential")
            if name.endswith(".py"):
                compile(body, name, "exec")
            z.writestr("apps/conest/" + name, body)
    with ZipFile(tmp) as z:
        if z.testzip() or z.namelist() != ["apps/conest/" + f for f in FILES]:
            raise ValueError("Archive validation failed")
    tmp.replace(target)
    print(target.name, target.stat().st_size, "bytes", hashlib.sha256(target.read_bytes()).hexdigest())


if __name__ == "__main__":
    package()
