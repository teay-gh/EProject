#!/usr/bin/env python3
"""KiCad schematic wire geometry / junction checker.

Complements parse_sch_nets.py (which recovers nets). Use this when:
  - Someone points at a crossing and asks "should these be connected?"
  - A power/signal net looks split and you need the missing junction coordinate.
  - You want a raw wire/junction dump around a region.

KiCad connectivity (eeschema) reminder:
  - Shared wire endpoints are connected.
  - Interior crossing of two wires is NOT connected unless a junction sits on it
    (crossing without junction is the normal "hop over" — not always an error).
  - A wire endpoint on another wire's interior is a T-join (usually still
    connected; a junction is the explicit 3+ wire mark).

Usage:
  python check_wire_junctions.py sheet.kicad_sch --near 86.36,78.74 --radius 15
  python check_wire_junctions.py sheet.kicad_sch --dump 70,20,130,100
  python check_wire_junctions.py sheet.kicad_sch --expect U15.1,L7.2,D6.2
  python check_wire_junctions.py sheet.kicad_sch --tjoins
  python check_wire_junctions.py sheet.kicad_sch --crossings

Exit codes: 0 clean/notes, 1 --expect pins are not on one net, 2 usage error.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from parse_sch_nets import key, load_sheet, num, parse_sexp  # noqa: E402


def load_geometry(path: Path):
    root = parse_sexp(path.read_text(encoding="utf-8"))
    wires: list[tuple[tuple[float, float], tuple[float, float]]] = []
    junctions: list[tuple[float, float]] = []
    no_connects: list[tuple[float, float]] = []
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
        elif t == "no_connect":
            for d in c:
                if isinstance(d, list) and d and d[0] == "at":
                    no_connects.append((num(d[1]), num(d[2])))
    return wires, junctions, no_connects


def near(pt, items, tol: float) -> bool:
    x, y = pt
    for qx, qy in items:
        if (x - qx) ** 2 + (y - qy) ** 2 <= tol * tol:
            return True
    return False


def seg_intersection(a, b, c, d, eps: float = 1e-9):
    """Return (x, y, kind) for segments ab and cd, or None.

    kind: cross | t_a_on_b | t_b_on_a | shared_end
    """
    ax, ay = a
    bx, by = b
    cx, cy = c
    dx, dy = d

    def almost(p, q):
        return abs(p[0] - q[0]) <= 1e-6 and abs(p[1] - q[1]) <= 1e-6

    for p in (a, b):
        for q in (c, d):
            if almost(p, q):
                return (p[0], p[1], "shared_end")

    r = (bx - ax, by - ay)
    s = (dx - cx, dy - cy)
    denom = r[0] * s[1] - r[1] * s[0]
    if abs(denom) < eps:
        return None

    t = ((cx - ax) * s[1] - (cy - ay) * s[0]) / denom
    u = ((cx - ax) * r[1] - (cy - ay) * r[0]) / denom
    tol_t = 1e-9
    if not (-tol_t <= t <= 1 + tol_t and -tol_t <= u <= 1 + tol_t):
        return None

    ix = ax + t * r[0]
    iy = ay + t * r[1]

    def on_interior(tval, uval):
        return tol_t < tval < 1 - tol_t and tol_t < uval < 1 - tol_t

    def on_end(tval):
        return tval <= tol_t or tval >= 1 - tol_t

    if on_interior(t, u):
        return (ix, iy, "cross")
    if on_end(t) and not on_end(u):
        return (ix, iy, "t_a_on_b")
    if on_end(u) and not on_end(t):
        return (ix, iy, "t_b_on_a")
    return (ix, iy, "shared_end")


def in_window(pt, win) -> bool:
    if not win:
        return True
    x1, y1, x2, y2 = win
    x, y = pt
    return min(x1, x2) <= x <= max(x1, x2) and min(y1, y2) <= y <= max(y1, y2)


def fmt_seg(seg) -> str:
    (x1, y1), (x2, y2) = seg
    return f"({x1:.2f},{y1:.2f})->({x2:.2f},{y2:.2f})"


def collect_meetings(wires):
    """All pairwise geometric meetings (excluding shared endpoints)."""
    out = []
    for i in range(len(wires)):
        for j in range(i + 1, len(wires)):
            hit = seg_intersection(*wires[i], *wires[j])
            if not hit:
                continue
            ix, iy, kind = hit
            if kind == "shared_end":
                continue
            out.append((ix, iy, kind, i, j, wires[i], wires[j]))
    return out


def print_meet(rec, junctions, no_connects, tol: float, label: str):
    ix, iy, kind, i, j, wi, wj = rec
    has_j = near((ix, iy), junctions, tol)
    has_nc = near((ix, iy), no_connects, tol)
    flag = "JUNCTION_OK" if has_j else "NO_JUNCTION"
    nc = " [+NC]" if has_nc else ""
    print(f"\n{label} ({kind}) @({ix:.2f},{iy:.2f}) {flag}{nc}")
    print(f"  A W[{i:03d}] {fmt_seg(wi)}")
    print(f"  B W[{j:03d}] {fmt_seg(wj)}")
    return has_j


def resolve_pins(data, tokens: list[str]):
    """Map 'U15.1' / 'U15.1SW' / 'L7.2' to pin dicts from load_sheet."""
    wanted = []
    for tok in tokens:
        tok = tok.strip()
        if not tok:
            continue
        if "." in tok:
            ref, pin = tok.split(".", 1)
        else:
            ref, pin = tok, ""
        matches = [
            p
            for plist in data["root_pins"].values()
            for p in plist
            if p["ref"].upper() == ref.upper()
            and (not pin or str(p["pin"]) == pin or str(p["pin"]).upper() == pin.upper())
        ]
        if not matches:
            print(f"  WARN: pin not found for {tok!r}", file=sys.stderr)
        wanted.extend(matches)
    return wanted


def main():
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("sch", type=Path)
    ap.add_argument("--tol", type=float, default=0.08, help="junction match tol mm (default 0.08)")
    ap.add_argument("--near", default="", help="focus point x,y")
    ap.add_argument("--radius", type=float, default=20.0, help="radius mm for --near")
    ap.add_argument("--dump", default="", help="dump geometry in box x1,y1,x2,y2")
    ap.add_argument(
        "--expect",
        default="",
        help="comma pin list e.g. U15.1,L7.2,D6.2 — fail if not on one net; "
        "then list nearby no-junction crossings as fix candidates",
    )
    ap.add_argument("--tjoins", action="store_true", help="list T-joins (endpoint on another wire)")
    ap.add_argument(
        "--crossings",
        action="store_true",
        help="list interior crossings without junction (normal hops unless intended to join)",
    )
    args = ap.parse_args()

    wires, junctions, no_connects = load_geometry(args.sch)
    print(f"File: {args.sch}")
    print(f"wires={len(wires)} junctions={len(junctions)} no_connects={len(no_connects)}")

    win = None
    if args.dump:
        parts = [float(x) for x in args.dump.split(",")]
        if len(parts) != 4:
            print("--dump needs x1,y1,x2,y2", file=sys.stderr)
            sys.exit(2)
        win = tuple(parts)

    cx = cy = None
    if args.near:
        parts = [float(x) for x in args.near.split(",")]
        if len(parts) != 2:
            print("--near needs x,y", file=sys.stderr)
            sys.exit(2)
        cx, cy = parts

    def keep(pt) -> bool:
        if win and not in_window(pt, win):
            return False
        if cx is not None:
            if (pt[0] - cx) ** 2 + (pt[1] - cy) ** 2 > args.radius**2:
                return False
        return True

    if win or cx is not None:
        print("\n=== Wires in window ===")
        for i, seg in enumerate(wires):
            mid = ((seg[0][0] + seg[1][0]) / 2, (seg[0][1] + seg[1][1]) / 2)
            if keep(seg[0]) or keep(seg[1]) or keep(mid):
                print(f"  W[{i:03d}] {fmt_seg(seg)}")
        print("\n=== Junctions in window ===")
        hit_j = False
        for jx, jy in junctions:
            if keep((jx, jy)):
                print(f"  J ({jx:.2f},{jy:.2f})")
                hit_j = True
        if not hit_j:
            print("  (none)")
        print("\n=== No-connects in window ===")
        hit_nc = False
        for nx, ny in no_connects:
            if keep((nx, ny)):
                print(f"  NC ({nx:.2f},{ny:.2f})")
                hit_nc = True
        if not hit_nc:
            print("  (none)")

    meetings = collect_meetings(wires)
    crosses = [m for m in meetings if m[2] == "cross"]
    tjoins = [m for m in meetings if m[2].startswith("t_")]
    crosses_noj = [m for m in crosses if not near((m[0], m[1]), junctions, args.tol)]
    crosses_j = [m for m in crosses if near((m[0], m[1]), junctions, args.tol)]
    tjoins_noj = [m for m in tjoins if not near((m[0], m[1]), junctions, args.tol)]

    if args.tjoins:
        print("\n=== T-joins (endpoint on another wire) ===")
        if not tjoins:
            print("  (none)")
        for rec in sorted(tjoins, key=lambda r: (r[1], r[0])):
            print_meet(rec, junctions, no_connects, args.tol, "T-JOIN")

    if args.crossings:
        print("\n=== Interior crossings WITHOUT junction (hop-over or missing join) ===")
        print("  Note: hop-over is normal in KiCad. Only fix if that point should electrically join.")
        if not crosses_noj:
            print("  (none)")
        for rec in sorted(crosses_noj, key=lambda r: (r[1], r[0])):
            print_meet(rec, junctions, no_connects, args.tol, "CROSS")
        if crosses_j:
            print(f"\n  ({len(crosses_j)} crossing(s) already have a junction — OK)")

    print(
        f"\nSummary: crossings_no_junction={len(crosses_noj)} "
        f"(hops unless intended), crossings_with_junction={len(crosses_j)}, "
        f"t_joins={len(tjoins)} (without_junction={len(tjoins_noj)})."
    )

    exit_code = 0

    if args.expect:
        tokens = [t for t in args.expect.split(",") if t.strip()]
        data = load_sheet(args.sch)
        pins = resolve_pins(data, tokens)
        print("\n=== --expect connectivity ===")
        if len(pins) < 2:
            print("  FAIL: need at least two resolved pins")
            exit_code = 1
        else:
            roots = {}
            for p in pins:
                # pin keys are snapped via key() in load_sheet
                r = None
                for root_, plist in data["root_pins"].items():
                    if p in plist:
                        r = root_
                        break
                roots[(p["ref"], str(p["pin"]))] = r
            uniq = set(roots.values())
            for (ref, pin), r in sorted(roots.items()):
                names = sorted(data["named"].get(r, [])) if r is not None else []
                pin_obj = next(p for p in pins if p["ref"] == ref and str(p["pin"]) == pin)
                print(
                    f"  {ref}.{pin} {pin_obj['name']:<12} @({pin_obj['x']:.2f},{pin_obj['y']:.2f}) "
                    f"net_names={names or ['<unnamed>']} root={r}"
                )
            if len(uniq) == 1 and None not in uniq:
                print("  OK: all listed pins share one net")
            else:
                print("  FAIL: pins are on DIFFERENT nets (open between them)")
                # Candidate missing junctions near those pins
                print("\n  Nearby crossings without junction (fix candidates):")
                pts = [(p["x"], p["y"]) for p in pins]
                shown = 0
                for rec in sorted(crosses_noj, key=lambda r: (r[1], r[0])):
                    ix, iy = rec[0], rec[1]
                    if any((ix - px) ** 2 + (iy - py) ** 2 <= 25.0**2 for px, py in pts):
                        print_meet(rec, junctions, no_connects, args.tol, "CANDIDATE")
                        shown += 1
                if not shown:
                    print("    (none within 25mm of listed pins — check sheet / mid-wire T-join)")
                exit_code = 1

    sys.exit(exit_code)


if __name__ == "__main__":
    main()
