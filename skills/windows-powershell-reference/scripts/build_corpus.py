#!/usr/bin/env python3
"""Build the compact snapshot from a commit of MicrosoftDocs/PowerShell-Docs."""

import argparse
from collections import Counter
import gzip
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tarfile

from psdocs import headings


VERSIONS = ("5.1", "7.6")
MAX_BYTES = 1024 * 1024
REPOSITORY = "https://github.com/MicrosoftDocs/PowerShell-Docs"
CONCEPTUAL = "reference/docs-conceptual/whats-new/differences-from-windows-powershell.md"
CMDLETS = set("""
Get-Help Get-Command Get-Member Where-Object ForEach-Object Select-Object Sort-Object
Group-Object Measure-Object Compare-Object Get-ChildItem Get-Item Test-Path Join-Path
Split-Path Resolve-Path New-Item Copy-Item Move-Item Remove-Item Rename-Item
Get-Content Set-Content Add-Content Out-File ConvertTo-Json ConvertFrom-Json
Import-Csv Export-Csv Select-String Write-Output Write-Host Write-Error Write-Warning
Get-Process Get-Service Invoke-WebRequest Invoke-RestMethod Get-Date Start-Process
Import-Module Get-Module Get-ExecutionPolicy Set-ExecutionPolicy
""".split())
LICENSES = ("LICENSE.md", "LICENSE-CODE.md", "ThirdPartyNotices.md")


def git(repo, *args):
    return subprocess.check_output(["git", "-C", str(repo), *args], stderr=subprocess.PIPE)


def metadata_field(text, key):
    if not text.startswith("---\n"):
        return ""
    header = text.split("\n---", 1)[0]
    match = re.search(r"^" + re.escape(key) + r":\s*([^\n]*)(?:\n([ \t]+[^\n]+(?:\n[ \t]+[^\n]+)*))?", header, re.M)
    if not match:
        return ""
    value = match[1].strip()
    if value in (">", ">-", "|", "|-"):
        value = " ".join((match[2] or "").split())
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        value = value[1:-1]
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("repo", type=Path, help="Official PowerShell-Docs Git checkout")
    parser.add_argument("--ref", default="HEAD")
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parent.parent)
    args = parser.parse_args()
    try:
        commit = git(args.repo, "rev-parse", "--verify", "--end-of-options", args.ref + "^{commit}").decode().strip()
        commit_date = git(args.repo, "show", "-s", "--format=%cI", commit).decode().strip()
        archive = git(args.repo, "archive", "--format=tar", commit,
                      *["reference/" + version for version in VERSIONS], CONCEPTUAL, *LICENSES)
        documents, notices = [], {}
        with tarfile.open(fileobj=io.BytesIO(archive)) as source:
            for member in source:
                if not member.isfile():
                    continue
                path = PurePosixPath(member.name)
                if member.name in LICENSES:
                    notices[member.name] = source.extractfile(member).read()
                    continue
                if path.suffix != ".md":
                    continue
                parts = path.parts
                selected = (member.name == CONCEPTUAL or
                            (len(parts) >= 4 and parts[1] in VERSIONS and
                             (path.stem in CMDLETS or
                              (parts[2:4] == ("Microsoft.PowerShell.Core", "About") and path.stem.startswith("about_")))))
                if not selected:
                    continue
                text = source.extractfile(member).read().decode("utf-8")
                version = parts[1] if parts[1] in VERSIONS else "conceptual"
                documents.append({"path": member.name, "version": version,
                                  "module": parts[2] if version != "conceptual" else "conceptual",
                                  "title": metadata_field(text, "title") or path.stem,
                                  "description": metadata_field(text, "description"),
                                  "online_url": metadata_field(text, "online version"),
                                  "headings": headings(text), "text": text})
        for version in VERSIONS:
            found = {PurePosixPath(d["path"]).stem for d in documents if d["version"] == version}
            missing = CMDLETS - found
            if missing or "about_Parsing" not in found:
                raise ValueError("Required coverage missing in %s: %s" % (version, sorted(missing)))
        if len(notices) != len(LICENSES) or not any(d["path"] == CONCEPTUAL for d in documents):
            raise ValueError("Upstream license or migration document missing.")
        # Adjacent versions of each topic compress efficiently without custom binary formats.
        documents.sort(key=lambda d: (PurePosixPath(d["path"]).name.casefold(), d["path"]))
        source_info = {"repository": REPOSITORY, "commit": commit, "commit_date": commit_date,
                       "documentation_license": "CC-BY-4.0", "upstream_code_license": "MIT"}
        corpus = {"schema_version": 1, "source": source_info, "versions": list(VERSIONS), "documents": documents}
        encoded = json.dumps(corpus, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        compressed = gzip.compress(encoded, compresslevel=9, mtime=0)
        if len(compressed) > MAX_BYTES:
            raise ValueError("Corpus would exceed the 1 MiB limit (%d bytes); review scope first." % len(compressed))
        manifest = {"schema_version": 1, "source": source_info, "versions": list(VERSIONS),
                    "coverage": "Core about_* topics, 44 common cmdlets per version, one migration article",
                    "document_count": len(documents),
                    "documents_by_version": dict(sorted(Counter(d["version"] for d in documents).items())),
                    "cmdlets": sorted(CMDLETS), "corpus_bytes": len(compressed),
                    "corpus_limit_bytes": MAX_BYTES, "corpus_sha256": hashlib.sha256(compressed).hexdigest()}
        destination = args.output / "references"
        destination.mkdir(parents=True, exist_ok=True)
        (destination / "corpus.json.gz").write_bytes(compressed)
        (destination / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        for name, contents in notices.items():
            (args.output / name).write_bytes(contents)
        print(json.dumps({"documents": len(documents), "corpus_bytes": len(compressed),
                          "commit": commit, "output": str(args.output)}, indent=2))
    except (OSError, ValueError, subprocess.CalledProcessError, tarfile.TarError) as error:
        print("Build failed: " + str(error), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
