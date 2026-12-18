#!/usr/bin/env python3
"""Extract nets from a KiCad .kicad_sch (S-expression) file.

Usage:
  python parse_sch_nets.py path/to/file.kicad_sch [--focus U1,Q5,PGD] [--sheet-root root.kicad_sch]

Prints symbols, labels, and nets. With --focus, only nets touching those refs or name substrings.
"""
from __future__ import annotations

import argparse
import math
import re
import sys
from collections import defaultdict
from pathlib import Path


def parse_sexp(s: str):
    tokens = re.findall(r'"[^"]*"|[()]|[^\s()]+', s)

    def unq(tok: str) -> str:
        if len(tok) >= 2 and tok[0] == '"' and tok[-1] == '"':
            return tok[1:-1]
        return tok

    def parse(i: int):
        if tokens[i] != "(":
            return unq(tokens[i]), i + 1
        i += 1
        lst = []
        while tokens[i] != ")":
            if tokens[i] == "(":
                node, i = parse(i)
                lst.append(node)
            else:
                lst.append(unq(tokens[i]))
                i += 1
        return lst, i + 1

    node, _ = parse(0)
    return node


def num(x) -> float | None:
    try:
        return float(x)
    except Exception:
        return None


def transform(px: float, py: float, at, mirror) -> tuple[float, float]:
    """Library Y-up -> schematic Y-down, then rotate, then mirror."""
    x0, y0, ang = at
    x, y = px, -py
    r = math.radians(ang or 0)
    c, s = math.cos(r), math.sin(r)
    xr = x * c + y * s
    yr = -x * s + y * c
    if mirror == "y":
        xr = -xr
    elif mirror == "x":
        yr = -yr
    return (round(x0 + xr, 4), round(y0 + yr, 4))


class UF:
    def __init__(self):
        self.p: dict = {}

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


def key(x, y):
    return (round(x * 100), round(y * 100))


def densify_wire(p1, p2, step=0.25):
    x1, y1 = p1
    x2, y2 = p2
    n = max(2, int(max(abs(x2 - x1), abs(y2 - y1)) / step) + 1)
    return [
        (x1 + (x2 - x1) * i / n, y1 + (y2 - y1) * i / n) for i in range(n + 1)
    ]


def load_sheet(path: Path):
    root = parse_sexp(path.read_text(encoding="utf-8"))
    wires, junctions, labels, global_labels, hier_labels, symbols, texts = (
        [],
        [],
        [],
        [],
        [],
        [],
        [],
    )
    for c in root:
        if not isinstance(c, list) or not c:
            continue
        t = c[0]
        if t == "wire":
            pts = []
            for d in c:
                if isinstance(d, list) and d and d[0] == "pts":
                    for p in d:
                        if isinstance(p, list) and p and p[0] == "xy":
                            pts.append((num(p[1]), num(p[2])))
            if len(pts) >= 2:
                wires.append((pts[0], pts[1]))
        elif t == "junction":
            for d in c:
                if isinstance(d, list) and d and d[0] == "at":
                    junctions.append((num(d[1]), num(d[2])))
        elif t == "text":
            name = c[1] if len(c) > 1 else ""
            at = next((d for d in c if isinstance(d, list) and d and d[0] == "at"), None)
            if at:
                texts.append((num(at[1]), num(at[2]), name))
        elif t in ("label", "global_label", "hierarchical_label"):
            name = c[1] if len(c) > 1 else "?"
            at = next((d for d in c if isinstance(d, list) and d and d[0] == "at"), None)
            if at:
                item = (num(at[1]), num(at[2]), name)
                if t == "label":
                    labels.append(item)
                elif t == "global_label":
                    global_labels.append(item)
                else:
                    hier_labels.append(item)
        elif t == "symbol":
            lib = ref = val = None
            at = None
            mirror = None
            dnp = False
            for d in c:
                if not isinstance(d, list) or not d:
                    continue
                if d[0] == "lib_id":
                    lib = d[1]
                elif d[0] == "at":
                    at = (num(d[1]), num(d[2]), num(d[3]) if len(d) > 3 else 0)
                elif d[0] == "mirror":
                    mirror = d[1]
                elif d[0] == "dnp":
                    dnp = d[1] == "yes"
                elif d[0] == "property" and len(d) > 2:
                    if d[1] == "Reference":
                        ref = d[2]
                    if d[1] == "Value":
                        val = d[2]
            symbols.append(dict(lib=lib, ref=ref, val=val, at=at, mirror=mirror, dnp=dnp))

    lib_pins: dict[str, list] = {}
    libsym = next((c for c in root if isinstance(c, list) and c and c[0] == "lib_symbols"), None)
    if libsym:
        for sym in libsym[1:]:
            if not (isinstance(sym, list) and sym and sym[0] == "symbol"):
                continue
            sname = sym[1]
            pins = []
            for sub in sym:
                if isinstance(sub, list) and sub and sub[0] == "symbol":
                    for p in sub:
                        if isinstance(p, list) and p and p[0] == "pin":
                            at = next((x for x in p if isinstance(x, list) and x and x[0] == "at"), None)
                            name = next((x for x in p if isinstance(x, list) and x and x[0] == "name"), None)
                            numn = next((x for x in p if isinstance(x, list) and x and x[0] == "number"), None)
                            if at and numn:
                                pins.append(
                                    dict(
                                        num=numn[1],
                                        name=name[1] if name else "",
                                        x=num(at[1]),
                                        y=num(at[2]),
                                    )
                                )
            lib_pins[sname] = pins

    pin_pts = []
    for s in symbols:
        if not s["ref"] or not s["at"]:
            continue
        for p in lib_pins.get(s["lib"], []):
            ax, ay = transform(p["x"], p["y"], s["at"], s["mirror"])
            pin_pts.append(
                dict(
                    x=ax,
                    y=ay,
                    ref=s["ref"],
                    pin=p["num"],
                    name=p["name"],
                    lib=s["lib"],
                    val=s["val"],
                    dnp=s["dnp"],
                )
            )

    uf = UF()
    all_pts: list[tuple] = []
    for seg in wires:
        pts = densify_wire(*seg)
        for a, b in zip(pts, pts[1:]):
            uf.union(key(*a), key(*b))
        all_pts.extend(pts)
    all_pts.extend(junctions)
    all_pts.extend((x, y) for x, y, n in labels + global_labels + hier_labels)

    for s in symbols:
        if s["lib"] and s["lib"].startswith("power:") and s["at"]:
            for p in lib_pins.get(s["lib"], []):
                ax, ay = transform(p["x"], p["y"], s["at"], s["mirror"])
                all_pts.append((ax, ay))
                uf.find(key(ax, ay))

    def snap_union(px, py, tol2=0.6**2):
        best, bd = None, 1e9
        for qx, qy in all_pts:
            d = (px - qx) ** 2 + (py - qy) ** 2
            if d < bd:
                bd, best = d, (qx, qy)
        if best and bd <= tol2:
            uf.union(key(px, py), key(*best))

    for p in pin_pts:
        snap_union(p["x"], p["y"])
    for x, y, n in labels + global_labels + hier_labels:
        snap_union(x, y)

    root_pins = defaultdict(list)
    for p in pin_pts:
        root_pins[uf.find(key(p["x"], p["y"]))].append(p)

    named = defaultdict(set)
    for x, y, n in labels:
        named[uf.find(key(x, y))].add(f"L:{n}")
    for x, y, n in global_labels:
        named[uf.find(key(x, y))].add(f"G:{n}")
    for x, y, n in hier_labels:
        named[uf.find(key(x, y))].add(f"H:{n}")
    for s in symbols:
        if s["lib"] and s["lib"].startswith("power:") and s["at"]:
            for p in lib_pins.get(s["lib"], []):
                ax, ay = transform(p["x"], p["y"], s["at"], s["mirror"])
                named[uf.find(key(ax, ay))].add(f"P:{s['val'] or s['lib']}")

    return dict(
        symbols=symbols,
        labels=labels,
        global_labels=global_labels,
        hier_labels=hier_labels,
        texts=texts,
        root_pins=root_pins,
        named=named,
        wires=wires,
    )


def summarize_symbols(symbols):
    print("=== Symbols (non-power) ===")
    rows = []
    for s in symbols:
        if not s["at"]:
            continue
        if s["lib"] and s["lib"].startswith("power:"):
            continue
        x, y, a = s["at"]
        rows.append((y, x, s))
    for _, _, s in sorted(rows):
        x, y, a = s["at"]
        print(
            f"  {str(s['ref']):<8} {str(s['val']):<24} {str(s['lib']):<40} "
            f"@({x:.2f},{y:.2f}) ang={a} mir={s['mirror']} dnp={s['dnp']}"
        )


def filter_focus(data, focus: list[str]):
    focus_u = [f.upper() for f in focus]
    for root_, plist in data["root_pins"].items():
        names = sorted(data["named"].get(root_, []))
        blob = " ".join(names) + " " + " ".join(f"{p['ref']}.{p['pin']}{p['name']}" for p in plist)
        blob_u = blob.upper()
        if any(f in blob_u for f in focus_u):
            yield names, plist


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("sch", type=Path)
    ap.add_argument("--focus", default="", help="comma refs or net-name substrings")
    args = ap.parse_args()

    data = load_sheet(args.sch)
    print(f"File: {args.sch}")
    print(f"symbols={len(data['symbols'])} wires={len(data['wires'])} labels={len(data['labels'])}")
    summarize_symbols(data["symbols"])

    print("\n=== Labels ===")
    for x, y, n in sorted(data["labels"] + data["hier_labels"] + data["global_labels"], key=lambda t: (t[2], t[0] or 0)):
        print(f"  {n:32} @({x:.2f},{y:.2f})")

    if data["texts"]:
        print("\n=== Text notes ===")
        for x, y, n in data["texts"]:
            print(f"  @({x:.2f},{y:.2f}) {n[:100]!r}")

    focus = [x.strip() for x in args.focus.split(",") if x.strip()]
    print("\n=== Nets ===")
    if focus:
        for names, plist in filter_focus(data, focus):
            print(f"\nNet: {names or ['<unnamed>']}")
            for p in sorted(plist, key=lambda z: (z["ref"], str(z["pin"]))):
                print(
                    f"  {p['ref']}.{p['pin']:<4} {p['name']:<16} "
                    f"@({p['x']:.2f},{p['y']:.2f}) {p['lib']} | {p['val']} dnp={p['dnp']}"
                )
    else:
        for root_, plist in sorted(data["root_pins"].items(), key=lambda kv: sorted(p["ref"] for p in kv[1])[0]):
            names = sorted(data["named"].get(root_, []))
            print(f"\nNet: {names or ['<unnamed>']}")
            for p in sorted(plist, key=lambda z: (z["ref"], str(z["pin"]))):
                print(
                    f"  {p['ref']}.{p['pin']:<4} {p['name']:<16} "
                    f"@({p['x']:.2f},{p['y']:.2f}) {p['lib']} | {p['val']} dnp={p['dnp']}"
                )


if __name__ == "__main__":
    main()
