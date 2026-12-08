"""Prepare a portable Windows interpreter for the read-only selection tools."""

import base64
import hashlib
import json
import os
import re
import shutil
import struct
import sys
import uuid
from importlib.metadata import distribution
from pathlib import Path
from zipfile import ZIP_STORED, ZipFile


# Map distributions to their import roots. Copy only wheel-owned runtime files.
PACKAGES = {
    "beautifulsoup4": "bs4", "soupsieve": "soupsieve", "typing-extensions": "typing_extensions.py",
    "requests": "requests", "urllib3": "urllib3", "certifi": "certifi", "idna": "idna",
    "charset-normalizer": "charset_normalizer", "pillow": "PIL",
}
SKIP_STDLIB = {"ensurepip", "idlelib", "lib2to3", "tkinter", "turtledemo", "venv"}
SCHEMA = 2


def wheel_file(name, item):
    parts = item.parts
    if not parts or item.is_absolute() or ".." in parts or "__pycache__" in parts:
        return False
    root = parts[0]
    if root.endswith(".dist-info"):
        if root.partition("-")[0].replace("_", "-").casefold() != name:
            return False
        return (len(parts) == 2 and parts[1] in {"METADATA", "WHEEL", "LICENSE", "LICENSE.txt"}
                or len(parts) >= 3 and parts[1] == "licenses")
    if root == PACKAGES[name]:
        return item.suffix.lower() in {".py", ".pyd", ".dll"} or item.as_posix() == "certifi/cacert.pem"
    if name == "pillow" and root.casefold() == "pillow.libs":
        return item.suffix.lower() == ".dll" or item.name.startswith(".load-order-")
    # charset-normalizer's Windows wheel shares a compiled mypyc module across its extensions.
    return (name == "charset-normalizer" and len(parts) == 1
            and re.fullmatch(r"[0-9a-f]+__mypyc\.[\w-]+\.pyd", root) is not None)


def runtime_id(base, version, packages):
    digest = hashlib.sha256()
    digest.update(f"{SCHEMA}/{sys.version}/{struct.calcsize('P')}".encode())
    for name in ("python.exe", f"python{version}.dll"):
        source = base / name
        digest.update(f"{name}/{source.stat().st_size}/{source.stat().st_mtime_ns}".encode())
    for name, package in packages.items():
        record = package.read_text("RECORD")
        if not record:
            raise RuntimeError(f"研究运行时需要已安装的 {name} wheel")
        digest.update(f"{name}/{package.version}\n{record}".encode())
    return digest.hexdigest()[:20]


def copy_interpreter(base, stage, version):
    exe = base / "python.exe"
    dll = base / f"python{version}.dll"
    for file in [exe, dll, base / "python3.dll", base / "LICENSE.txt", *base.glob("vcruntime*.dll")]:
        shutil.copyfile(file, stage / file.name)
    target = stage / "DLLs"
    target.mkdir()
    for file in (base / "DLLs").iterdir():
        native_module = file.suffix.lower() == ".pyd" and file.stem in sys.stdlib_module_names
        dependency = file.name in {"sqlite3.dll", "zlib1.dll"} or re.fullmatch(r"lib(?:ssl|crypto|ffi)-[\w.-]+\.dll", file.name)
        if (native_module and file.stem != "_tkinter") or dependency:
            shutil.copyfile(file, target / file.name)

    # Restrict the archive to CPython module roots, excluding local customizations and site-packages.
    lib = base / "Lib"
    with ZipFile(stage / f"python{version}.zip", "w", compression=ZIP_STORED) as archive:
        for module in lib.iterdir():
            if module.stem not in sys.stdlib_module_names or module.stem in SKIP_STDLIB:
                continue
            files = module.rglob("*.py") if module.is_dir() else [module]
            for source in files:
                relative = source.relative_to(lib)
                if source.suffix == ".py" and not {"test", "tests", "__pycache__"}.intersection(relative.parts):
                    archive.write(source, relative.as_posix())


def copy_packages(packages, stage):
    site = stage / "Lib" / "site-packages"
    for name, package in packages.items():
        source_root = package.locate_file("").resolve()
        for item in package.files or ():
            if not wheel_file(name, item):
                continue
            source = package.locate_file(item).resolve()
            if not source.is_relative_to(source_root) or not item.hash or item.hash.mode != "sha256":
                raise RuntimeError(f"无法核实 {name} 的运行文件 {item}")
            data = source.read_bytes()
            checksum = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode("ascii")
            if checksum != item.hash.value:
                raise RuntimeError(f"{name} 的运行文件与已安装 wheel 记录不一致: {item}")
            target = site.joinpath(*item.parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)


def research_python(cache_dir: Path) -> Path:
    """Return a host-prepared interpreter. cache_dir must be outside the job's writable workspace."""
    if os.name != "nt":
        return Path(sys.executable).resolve()
    base = Path(sys.base_prefix)
    version = f"{sys.version_info.major}{sys.version_info.minor}"
    packages = {name: distribution(name) for name in PACKAGES}
    signature = runtime_id(base, version, packages)
    cache = Path(cache_dir).resolve()
    destination = cache / f"cpython-{version}-{signature}"
    executable = destination / "python.exe"
    marker = destination / "runtime.json"
    if marker.is_file() and executable.is_file():
        return executable

    cache.mkdir(parents=True, exist_ok=True)
    # TemporaryDirectory creates a private 0700 ACL on Windows. A normal directory
    # inherits the managed cache's existing read permissions and retains them after the rename.
    stage = cache / (".python-stage-" + uuid.uuid4().hex)
    stage.mkdir()
    try:
        copy_interpreter(base, stage, version)
        copy_packages(packages, stage)
        # Selection tools will execute this shared runtime only inside the restricted job.
        summary = {"schema": SCHEMA, "fingerprint": signature, "packages": {k: p.version for k, p in packages.items()}}
        (stage / marker.name).write_text(json.dumps(summary, indent=2), encoding="utf-8")
        try:
            stage.rename(destination)
        except OSError:
            # A parallel preparation may have completed the same immutable version first.
            if not (marker.is_file() and executable.is_file()):
                raise
    finally:
        if stage.exists():
            shutil.rmtree(stage)
    return executable
