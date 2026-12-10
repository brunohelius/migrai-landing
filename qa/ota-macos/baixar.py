"""Download only the files approved for this QA job. Keep credentials out of the app process."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import sys
from urllib.parse import urlsplit

def acquire(links, asset, output):
    identity = str(asset["id"])
    url = urlsplit(links[identity])
    if (url.scheme != "https" or url.netloc != "release-assets.githubusercontent.com"
            or not url.path.startswith("/github-production-release-asset/1308023291/")):
        raise SystemExit("Origem de download inválida")
    conn = http.client.HTTPSConnection(url.netloc, timeout=90)
    try:
        conn.request("GET", url.path + "?" + url.query, headers={"User-Agent":"MIGRAI-Desktop-QA"})
        response = conn.getresponse()
        if response.status != 200 or int(response.getheader("Content-Length", "-1")) != asset["size"]:
            raise SystemExit(f"Falha de download ou tamanho incorreto, HTTP {response.status}")
        digest = hashlib.sha256()
        with output.open("xb") as destination:
            while data := response.read(1024 * 1024):
                digest.update(data)
                destination.write(data)
        if digest.hexdigest() != asset["sha256"] or output.stat().st_size != asset["size"]:
            raise SystemExit("Falha de integridade")
        print(f"Arquivo {identity} conferido. SHA-256 {digest.hexdigest()}, {output.stat().st_size} bytes.")
    finally:
        conn.close()

def main():
    links = json.loads(os.environ.pop("MIGRAI_QA_RELEASE_URLS"))
    root = Path(os.environ["RUNNER_TEMP"]) / "migrai-custody"
    root.mkdir(mode=0o700)
    if sys.argv[1:] == ["smoke"]:
        acquire(links, {"id":858612232, "size":944285, "sha256":"2320b0415bc6526236c96a8673b3b2fcced4d980569704b6e5437f012416bef2"}, root/"smoke.blockmap")
        return
    release = json.loads(Path(__file__).with_name("candidata.json").read_bytes())
    if release["releaseId"] != 476193189 or release["commit"] != "a65a0164658fcab0a0c50b496abf12f7e0100442":
        raise SystemExit("Revisão inesperada")
    if os.environ["QA_INITIAL_VERSION"] == "1.0.17":
        acquire(links, {"id":858612217, "size":933779584, "sha256":"163335377c831970e3c134038e012d9287fcd277beba573e78ff1104475f9bfb"}, root/"old.zip")
    for name in ("Migrai-1.0.18-mac-arm64.zip", "Migrai-1.0.18-mac-arm64.zip.blockmap"):
        acquire(links, release["assets"][name], root/name)

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        raise SystemExit(f"Download interrompido ({type(exc).__name__})") from None
