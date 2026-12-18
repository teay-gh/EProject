#!/usr/bin/env python3
"""Read a small, versioned PowerShell documentation snapshot. Python stdlib only."""

import argparse
import gzip
import hashlib
import json
from pathlib import Path
import re
import sys


ROOT = Path(__file__).resolve().parent.parent


def headings(text):
    """Return real ATX headings, ignoring YAML frontmatter and fenced examples."""
    result = []
    fence = None
    frontmatter = text.startswith("---\n")
    for number, line in enumerate(text.splitlines(), 1):
        if frontmatter:
            if number > 1 and line == "---":
                frontmatter = False
            continue
        marker = re.match(r"^\s*(`{3,}|~{3,})(.*)$", line)
        if marker:
            token, suffix = marker.groups()
            if fence is None:
                fence = token
            elif token[0] == fence[0] and len(token) >= len(fence) and not suffix.strip():
                fence = None
            continue
        if fence is None:
            match = re.match(r"^(#{1,6})\s+(.+?)\s*#*\s*$", line)
            if match:
                result.append({"line": number, "level": len(match[1]), "title": match[2]})
    return result


def normalize(value):
    return re.sub(r"[\W_]+", "", value.casefold())


def load_corpus():
    with gzip.open(ROOT / "references/corpus.json.gz", "rt", encoding="utf-8") as stream:
        data = json.load(stream)
    if data.get("schema_version") != 1:
        raise ValueError("Unsupported corpus format; rebuild the snapshot.")
    return data


def select_documents(data, version):
    available = data["versions"] + ["conceptual", "all"]
    if version not in available:
        raise ValueError("Version not bundled: %s. Available: %s. Consult official docs for other versions."
                         % (version, ", ".join(available)))
    return [doc for doc in data["documents"] if version == "all" or doc["version"] == version]


def source_url(data, doc):
    return "%s/blob/%s/%s" % (data["source"]["repository"], data["source"]["commit"], doc["path"])


def summary(data, doc):
    return {key: doc[key] for key in ("title", "version", "module", "path")} | {
        "source_url": source_url(data, doc), "online_url": doc["online_url"]}


def search(data, args):
    query = args.query.strip().casefold()
    if not query:
        raise ValueError("Provide a topic, cmdlet, or English keyword.")
    tokens = query.split()
    matches = []
    for doc in select_documents(data, args.version or "5.1"):
        title = doc["title"].casefold()
        metadata = " ".join([title, doc["module"], doc["description"],
                             " ".join(h["title"] for h in doc["headings"])]).casefold()
        exact = bool(normalize(query)) and normalize(query) == normalize(title)
        metadata_match = all(token in metadata for token in tokens)
        body = doc["text"].casefold() if args.full_text else ""
        if not (exact or metadata_match or (args.full_text and all(t in body for t in tokens))):
            continue
        score = 1000 * exact + 100 * (query in title) + 10 * metadata_match
        score += sum(token in title for token in tokens)
        hit = summary(data, doc)
        hit["description"] = doc["description"]
        if args.full_text:
            line_hits = []
            for number, line in enumerate(doc["text"].splitlines(), 1):
                if any(token in line.casefold() for token in tokens):
                    line_hits.append({"line": number, "text": line[:240]})
                if len(line_hits) == 3:
                    break
            hit["matching_lines"] = line_hits
        matches.append((score, doc["path"], hit))
    matches.sort(key=lambda item: (-item[0], item[1]))
    return {"query": args.query, "version": args.version or "5.1", "matched": len(matches),
            "results": [hit for _, _, hit in matches[:args.limit]],
            "note": "Selected offline coverage only; no match does not prove a feature is absent."}


def read(data, args):
    topic = args.topic.replace("\\", "/")
    if topic.endswith(".md"):
        topic = topic[:-3]
    if topic.startswith("reference/"):
        documents = [d for d in data["documents"] if d["path"][:-3].casefold() == topic.casefold()]
        if args.version:
            allowed = select_documents(data, args.version)
            documents = [d for d in documents if d in allowed]
    else:
        documents = [d for d in select_documents(data, args.version or "5.1")
                     if normalize(Path(d["path"]).stem) == normalize(topic)]
    if not documents:
        raise ValueError("Topic not bundled for this version: %s. Use search or consult official docs; no version fallback was used."
                         % args.topic)
    if len(documents) > 1:
        raise ValueError("Ambiguous topic; use a full reference/... path: " +
                         ", ".join(d["path"] for d in documents))
    doc = documents[0]
    result = summary(data, doc)
    if args.headings:
        result["headings"] = doc["headings"]
        return result
    lines = doc["text"].splitlines()
    lower, upper = 1, len(lines)
    if args.section:
        target = args.section.casefold()
        candidates = [h for h in doc["headings"] if h["title"].casefold() == target]
        if not candidates:
            candidates = [h for h in doc["headings"] if target in h["title"].casefold()]
        if len(candidates) != 1:
            raise ValueError("Section is missing or ambiguous. Use --headings to select its exact title.")
        heading = candidates[0]
        lower = heading["line"]
        for later in doc["headings"]:
            if later["line"] > lower and later["level"] <= heading["level"]:
                upper = later["line"] - 1
                break
    start = args.start_line if args.start_line is not None else lower
    if not lower <= start <= upper:
        raise ValueError("--start-line must be within the selected range %d-%d." % (lower, upper))
    end = min(upper, start + args.max_lines - 1)
    result.update(line_start=start, line_end=end, total_lines=len(lines),
                  selected_range=[lower, upper], truncated=end < upper,
                  next_start_line=end + 1 if end < upper else None,
                  content="\n".join(lines[start - 1:end]))
    return result


def bounded_integer(low, high):
    def parse(value):
        number = int(value)
        if not low <= number <= high:
            raise argparse.ArgumentTypeError("must be between %d and %d" % (low, high))
        return number
    return parse


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("info", help="Show provenance, scope, and archive integrity")
    search_parser = commands.add_parser("search", help="Search titles and headings; optionally full text")
    search_parser.add_argument("query")
    search_parser.add_argument("--version", help="5.1 (default), 7.6, conceptual, or all")
    search_parser.add_argument("--full-text", action="store_true")
    search_parser.add_argument("--limit", type=bounded_integer(1, 50), default=8)
    read_parser = commands.add_parser("read", help="Read one topic, section, or line range")
    read_parser.add_argument("topic")
    read_parser.add_argument("--version", help="5.1 by default; a full reference path selects its own version")
    mode = read_parser.add_mutually_exclusive_group()
    mode.add_argument("--headings", action="store_true")
    mode.add_argument("--section")
    read_parser.add_argument("--start-line", type=bounded_integer(1, 1000000))
    read_parser.add_argument("--max-lines", type=bounded_integer(1, 500), default=160)
    read_parser.add_argument("--json", action="store_true", help="Machine-readable output")
    args = parser.parse_args()
    try:
        data = load_corpus()
        if args.command == "info":
            result = json.loads((ROOT / "references/manifest.json").read_text(encoding="utf-8"))
            digest = hashlib.sha256((ROOT / "references/corpus.json.gz").read_bytes()).hexdigest()
            if digest != result["corpus_sha256"]:
                raise ValueError("Corpus checksum mismatch; restore or rebuild the snapshot.")
            result["integrity"] = "sha256 verified"
        elif args.command == "search":
            result = search(data, args)
        else:
            result = read(data, args)
        if args.command == "read" and not args.json:
            print("Title: %s\nVersion: %s\nSource: %s" %
                  (result["title"], result["version"], result["source_url"]))
            if result["online_url"]:
                print("Official online version: " + result["online_url"])
            if "headings" in result:
                for heading in result["headings"]:
                    print("%5d  %s %s" % (heading["line"], "#" * heading["level"], heading["title"]))
            else:
                print("Lines: %d-%d / %d\n" % (result["line_start"], result["line_end"], result["total_lines"]))
                print(result["content"])
                if result["truncated"]:
                    print("\n[TRUNCATED: continue with --start-line %d]" % result["next_start_line"])
        else:
            print(json.dumps(result, ensure_ascii=False, indent=2))
    except (OSError, EOFError, ValueError, KeyError) as error:
        print("Error: " + str(error), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
