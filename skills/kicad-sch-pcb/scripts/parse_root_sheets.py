#!/usr/bin/env python3
"""List hierarchical sheet pins on a KiCad root .kicad_sch and how wires join them.

Usage:
  python parse_root_sheets.py path/to/root.kicad_sch
"""
from __future__ import annotations

import argparse
import re
from collections import defaultdict
from pathlib import Path


def extract_balanced(text: str, start: int) -> str:
    depth = 0
    i = start
    in_str = False
    while i < len(text):
        ch = text[i]
        if in_str:
            if ch == "\\":
                i += 2
                continue
            if ch == '"':
                in_str = False
        else:
            if ch == '"':
                in_str = True
            elif ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
                if depth == 0:
                    return text[start : i + 1]
        i += 1
    return text[start:]


def key(x, y):
    return (round(x * 100), round(y * 100))


class UF:
    def __init__(self):
        self.p = {}

    def find(self, a):
        self.p.setdefault(a, a)
        while self.p[a] != a:
            self.p[a] = self.p[self.p[a]]
            a = self.p[a]
        return a

    def union(self, a, b):
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.p[rb] = ra


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("sch", type=Path)
    args = ap.parse_args()
    text = args.sch.read_text(encoding="utf-8")

    sheets = []
    for m in re.finditer(r"\(sheet\b", text):
        block = extract_balanced(text, m.start())
        name = re.search(r'\(property "Sheetname" "([^"]+)"', block)
        file = re.search(r'\(property "Sheetfile" "([^"]+)"', block)
        pins = re.findall(r'\(pin "([^"]+)" (\w+)\s*\n\s*\(at ([0-9.]+) ([0-9.]+)', block)
        if name:
            sheets.append(
                dict(
                    name=name.group(1),
                    file=file.group(1) if file else None,
                    pins=[(p[0], p[1], float(p[2]), float(p[3])) for p in pins],
                )
            )

    print(f"File: {args.sch}")
    print(f"sheets={len(sheets)}")
    for s in sheets:
        print(f"\nSHEET {s['name']} ({s['file']})")
        for p in s["pins"]:
            print(f"  {p[0]:32} {p[1]:12} @({p[2]}, {p[3]})")

    wires = []
    for m in re.finditer(r"\(wire\b", text):
        block = extract_balanced(text, m.start())
        pts = re.findall(r"\(xy ([0-9.]+) ([0-9.]+)\)", block)
        if len(pts) >= 2:
            wires.append(((float(pts[0][0]), float(pts[0][1])), (float(pts[1][0]), float(pts[1][1]))))
    print(f"\nwires={len(wires)}")

    uf = UF()
    all_pts = []
    for (x1, y1), (x2, y2) in wires:
        n = max(2, int(max(abs(x2 - x1), abs(y2 - y1)) / 0.25) + 1)
        pts = [(x1 + (x2 - x1) * i / n, y1 + (y2 - y1) * i / n) for i in range(n + 1)]
        for a, b in zip(pts, pts[1:]):
            uf.union(key(*a), key(*b))
        all_pts.extend(pts)

    pin_nodes = []
    for s in sheets:
        for pname, pdir, px, py in s["pins"]:
            pin_nodes.append((s["name"], pname, px, py))
            best, bd = None, 1e9
            for qx, qy in all_pts:
                d = (px - qx) ** 2 + (py - qy) ** 2
                if d < bd:
                    bd, best = d, (qx, qy)
            if best and bd <= 0.3**2:
                uf.union(key(px, py), key(*best))

    groups = defaultdict(list)
    for sname, pname, px, py in pin_nodes:
        groups[uf.find(key(px, py))].append(f"{sname}.{pname}")

    print("\n=== Connected sheet-pin groups (len>1 or name match) ===")
    for members in groups.values():
        if len(members) > 1 or any(re.search(r"PG|UART|MCLR|ICSP", m, re.I) for m in members):
            print(members)

    # name mismatch heuristic: same y-level pins with similar names not grouped
    print("\n=== Possible hierarchical name mismatches (heuristic) ===")
    # collect all pin names
    all_names = sorted({p[0] for s in sheets for p in s["pins"]})
    # e.g. PGD_ vs PGC_ similar suffix
    for i, a in enumerate(all_names):
        for b in all_names[i + 1 :]:
            if a == b:
                continue
            # high similarity
            if a.replace("PGD", "PGC") == b or b.replace("PGD", "PGC") == a:
                # check if any pins with these names share a wire group
                ga = {uf.find(key(px, py)) for s in sheets for n, _, px, py in s["pins"] if n == a}
                gb = {uf.find(key(px, py)) for s in sheets for n, _, px, py in s["pins"] if n == b}
                linked = bool(ga & gb)
                print(f"  {a} <-> {b}  wired_together={linked}")


if __name__ == "__main__":
    main()
