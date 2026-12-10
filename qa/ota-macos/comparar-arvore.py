"""Confirm a native ZIP round trip leaves the signed bundle tree unchanged."""

import hashlib
import json
import os
from pathlib import Path
import stat
import sys


def describe(root):
    observed = {}
    for current, directories, files in os.walk(root):
        for item in directories + files:
            file = Path(current) / item
            relative = str(file.relative_to(root))
            mode = file.lstat().st_mode
            if stat.S_ISLNK(mode):
                link = os.readlink(file)
                if os.path.isabs(link):
                    raise SystemExit(f"Link absoluto inesperado: {relative}")
                observed[relative] = (mode, link)
            elif stat.S_ISREG(mode):
                digest = hashlib.sha256()
                with file.open("rb") as stream:
                    while block := stream.read(1024 * 1024):
                        digest.update(block)
                observed[relative] = (mode, digest.hexdigest())
            elif stat.S_ISDIR(mode):
                observed[relative] = (mode, None)
            else:
                raise SystemExit(f"Entrada incompatível: {relative}")
    return (root.lstat().st_mode, observed)


source, extracted = (Path(value) for value in sys.argv[1:])
left_mode, left = describe(source)
right_mode, right = describe(extracted)
different = [path for path in sorted(left.keys() | right.keys()) if left.get(path) != right.get(path)]
if left_mode != right_mode or different:
    raise SystemExit(f"Árvore divergente após repacotar: modo raiz {left_mode:o}/{right_mode:o}; {len(different)} diferenças: {different[:8]}")
print("Árvore do app após repacotar", json.dumps({"entries": len(left), "sameModes": True, "sameLinks": True, "sameBytes": True}))
