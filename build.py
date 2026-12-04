#!/usr/bin/env python3
"""Packs module/ into an installable root module zip with LF line endings and unix permissions.

    python build.py   ->   build/ZeroXWare-OTA-Guard-<version>.zip
"""
import pathlib
import sys
import zipfile

HERE = pathlib.Path(__file__).resolve().parent
MODULE = HERE / "module"
OUT_DIR = HERE / "build"
EXECUTABLE = {"update-binary"}
TEXT = {".sh", ".prop", ".html", ".css", ".js", ""}


def module_version() -> str:
    for line in (MODULE / "module.prop").read_text(encoding="utf-8").splitlines():
        if line.startswith("version="):
            return line.split("=", 1)[1].strip()
    sys.exit("module.prop has no version=")


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    out = OUT_DIR / f"ZeroXWare-OTA-Guard-{module_version()}.zip"
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
        for path in sorted(p for p in MODULE.rglob("*") if p.is_file()):
            rel = path.relative_to(MODULE).as_posix()
            data = path.read_bytes()
            if path.suffix in TEXT:
                data = data.replace(b"\r\n", b"\n")
            mode = 0o755 if path.suffix == ".sh" or path.name in EXECUTABLE else 0o644
            info = zipfile.ZipInfo(rel, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = (0o100000 | mode) << 16
            zf.writestr(info, data)
    print(out)


if __name__ == "__main__":
    main()
