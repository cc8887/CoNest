"""Install the optional offline helper next to the app. No pip or system changes."""
from pathlib import Path
import hashlib
import os
import platform
import shutil
import sys
import tempfile
import zipfile

ROOT = Path("/var/lib/conest-cam/duplex-v1")
WHEELS = {
    "aiofiles-25.1.0-py3-none-any.whl": "abe311e527c862958650f9438e859c1fa7568a141b22abcd015e120e86a85695",
    "livekit-1.4.0-py3-none-manylinux_2_28_aarch64.whl": "8c30ef0f32ecfc9db09721c140583b04b696fcb0863481e81d7efd3ef0928ff7",
    "sherpa_onnx_core-2.0.4-py3-none-manylinux2014_aarch64.whl": "a3660eb06de68740740877fc9362ef871f2ea37f9bc4b9daf1b6309f5ede54a0",
    "sherpa_onnx-2.0.4-cp313-cp313-manylinux2014_aarch64.manylinux_2_17_aarch64.whl":
        "e6d37cbc0c68f944e22dd920b26dcabf7a83c395ed05d99165c06ab8c1fc83e8",
}
MODEL = {
    "decoder-epoch-99-avg-1.int8.onnx": "22f123bb8cba9b38974b3df18a3f45e7081f4985ebb2e075d9f21f618c468bbf",
    "encoder-epoch-99-avg-1.int8.onnx": "1c556ea57cec304e55ec4b72e52c1cc098bb01476ed7d90f3de939fe126487b1",
    "joiner-epoch-99-avg-1.int8.onnx": "a7cf9d82757bdcf786059454495a9ca95e4bd7347f72473fc08d794475c36169",
    "README.md": "515751f07faad368f0863ae41773ff09635eba5920122d549abb8e45d5c88282",
    "tokens.txt": "8b294db9045d6e5f94647f4c1eec1af4da143a75053c399611444b378ff966ac",
}


def verify(path, expected):
    with path.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != expected:
            raise ValueError(path.name)


def install():
    if sys.version_info[:2] != (3, 13) or platform.machine() != "aarch64":
        raise SystemExit("Requires MaixCAM2 ARM64 Python 3.13")
    if ROOT.exists() or ROOT.is_symlink():
        raise SystemExit("Version already installed")
    os.umask(0o077)
    ROOT.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(dir=ROOT.parent) as tmp:
        stage = Path(tmp) / "bundle"
        (stage / "model").mkdir(parents=True)
        for name, digest in MODEL.items():
            dst = stage / "model" / name
            shutil.copyfile(Path("model") / name, dst)
            verify(dst, digest)
        for name, digest in WHEELS.items():
            path = Path(tmp) / name
            shutil.copyfile(name, path)
            verify(path, digest)
            with zipfile.ZipFile(path) as archive:
                archive.extractall(stage / "lib")
        stage.rename(ROOT)
    print("Installed", ROOT)


if __name__ == "__main__":
    install()
