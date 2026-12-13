"""Locate only the official isolated test distribution's real native payload."""
import importlib.metadata
import os
from pathlib import Path
import sys

prefix = Path(sys.prefix).resolve()
checkout = Path.cwd().resolve()
if prefix == Path(sys.base_prefix).resolve() or prefix == checkout or checkout in prefix.parents:
    raise SystemExit("Ruff qualification requires an isolated environment outside the checkout")
distribution = importlib.metadata.distribution("ruff")
if distribution.metadata["Name"] != "ruff" or distribution.version != "0.17.7":
    raise SystemExit("Unexpected Ruff test distribution")
candidates = set()
for item in distribution.files or []:
    if item.name not in ("ruff", "ruff.exe"):
        continue
    path = distribution.locate_file(item).resolve()
    if prefix not in path.parents or not path.is_file() or not os.access(path, os.X_OK):
        raise SystemExit("Ruff payload is outside its isolated distribution")
    with path.open("rb") as payload:
        header = payload.read(4)
    native = (sys.platform == "linux" and header == b"\x7fELF") or (
        sys.platform == "darwin" and header.hex() in ("cffaedfe", "cefaedfe", "feedfacf", "feedface", "cafebabe", "bebafeca")
    ) or (sys.platform == "win32" and header[:2] == b"MZ")
    if native:
        candidates.add(path)
if len(candidates) != 1:
    raise SystemExit("Expected exactly one real native Ruff payload")
print(candidates.pop())
