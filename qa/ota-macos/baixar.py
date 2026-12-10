"""Fetch the immutable public archive and blockmap for this OTA comparison."""

import hashlib
import json
import os
from pathlib import Path
import subprocess


RELEASE = "https://github.com/brunohelius/migrai-landing/releases/download/desktop-v1.0.19/"
ARCHIVE = "Migrai-1.0.19-mac-arm64.zip"


def acquire(name, asset, output):
    subprocess.run([
        "/usr/bin/curl", "-fsSL", "--proto", "=https", "--proto-redir", "=https",
        "--retry", "2", "--max-time", "180", RELEASE + name, "-o", str(output),
    ], check=True)
    checksum = hashlib.sha256()
    with output.open("rb") as stream:
        while block := stream.read(1024 * 1024):
            checksum.update(block)
    digest = checksum.hexdigest()
    size = output.stat().st_size
    if (size, digest) != (asset["size"], asset["sha256"]):
        raise SystemExit(f"Integridade divergente: {name}")
    print(f"Ativo público {asset['id']}: {digest}, {size} bytes ({name})")


def main():
    if (os.getenv("GITHUB_ACTIONS"), os.getenv("GITHUB_REPOSITORY")) != ("true", "brunohelius/migrai-landing"):
        raise SystemExit("Este comando exige o runner de QA do repositório público")
    custody = Path(os.environ["RUNNER_TEMP"]) / "migrai-custody"
    custody.mkdir(mode=0o700)
    receipt = json.loads(Path(__file__).with_name("candidata.json").read_bytes())
    if (receipt["releaseId"], receipt["commit"]) != (476259014, "64fdf4661fd9df1c37e89094eb1ba838082a3381"):
        raise SystemExit("Revisão inesperada")
    for name in (ARCHIVE, ARCHIVE + ".blockmap"):
        acquire(name, receipt["assets"][name], custody / name)


if __name__ == "__main__":
    main()
