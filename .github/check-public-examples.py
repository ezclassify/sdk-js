"""Keep public examples fictional. Run from the repository root with Python 3."""
import os
import re
import subprocess
import sys
from pathlib import Path

# Keep this check self-contained so forks can run it without credentials.
# Canonical copy: ezclassify/.github at .github/check-public-examples.py.
MARK = re.compile(
    rb"(?:\b|_)(?:(?:noforn|orcon|relido|fouo|nocontract|propin|"
    rb"rel[ _-]+to|fed[ _-]+only|si-g|sci[_-]controls|hcs|tk|top[ _-]+secret|"
    rb"(?:capco|cui)[_-]demo|classified by|declassify on)(?:\b|_)|"
    rb"ism[\"']?\s*:\s*[\"']rd[\"']|"
    rb"(?:capco|cui|secret|unclassified|ts)\s*//|"
    rb"(?:s|u|c)\s*//(?:si|tk|nf|oc)\b)",
    re.I,
)
SCHEME = re.compile(rb"(?:\b|_)(?:capco|cui|nara)(?:\b|_)", re.I)
FENCE = re.compile(rb"^\s*(```+|~~~+)")


def first_violation(path, lines):
    """Allow scheme names in capability descriptions and reporting notices."""
    metadata = path.name in {"package.json", "pom.xml", "pyproject.toml"}
    metadata = metadata or path.suffix == ".csproj"
    prose = path.suffix in {".md", ".mdx", ".rst"}
    notice = path.parts[:2] == (".github", "ISSUE_TEMPLATE")
    fence = None
    for number, line in enumerate(lines, 1):
        if prose and (match := FENCE.match(line)):
            marker = match[1]
            if not fence:
                fence = marker
            elif marker.startswith(fence):
                fence = None
        if MARK.search(line) or re.search(rb"""["']SECRET["']""", line):
            return number
        if SCHEME.search(line) and not (
            (prose and not fence) or metadata or notice
            or (path.name == "doc.go" and line.startswith(b"//"))
        ):
            return number
    return None


def main():
    failed = False
    for raw in subprocess.check_output(["git", "ls-files", "-z"]).split(b"\0"):
        if not raw:
            continue
        path = Path(os.fsdecode(raw))
        if path == Path(".github/check-public-examples.py"):
            continue
        if path.is_symlink() or not path.is_file():
            continue
        with path.open("rb") as source:
            if b"\0" in source.read(8192):
                continue
            source.seek(0)
            first = first_violation(path, source)
        if first:
            # Report the location without copying the example into CI logs.
            print(f"{str(path)!r}:{first}: use a fictional marking example", file=sys.stderr)
            failed = True
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
