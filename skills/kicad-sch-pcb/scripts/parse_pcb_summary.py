#!/usr/bin/env python3
"""Summarize a KiCad .kicad_pcb: layers, nets, footprints, board outline bbox.

Usage:
  python parse_pcb_summary.py path/to/file.kicad_pcb [--refs U15,J5,Q5]
"""
from __future__ import annotations

import argparse
import re
from collections import Counter
from pathlib import Path


def first_prop_near(block_start_text: str, name: str, window: int = 2500) -> str | None:
    m = re.search(rf'\(property "{re.escape(name)}" "([^"]*)"', block_start_text[:window])
    return m.group(1) if m else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pcb", type=Path)
    ap.add_argument("--refs", default="", help="comma list of Reference designators to detail")
    args = ap.parse_args()

    # Stream-friendly: read once but avoid O(n^2) paren scans
    text = args.pcb.read_text(encoding="utf-8", errors="replace")
    print(f"File: {args.pcb}")
    print(f"size_bytes={args.pcb.stat().st_size}")

    gen = re.search(r'\(generator "([^"]+)"\)', text)
    ver = re.search(r"\(version (\d+)\)", text)
    genv = re.search(r'\(generator_version "([^"]+)"\)', text)
    print(
        f"version={ver.group(1) if ver else '?'} "
        f"generator={gen.group(1) if gen else '?'} "
        f"gen_ver={genv.group(1) if genv else '?'}"
    )

    print("\n=== Layer table (head) ===")
    # layer stack is near the top before setup/footprints
    head = text[:12000]
    for m in re.finditer(r'\((\d+)\s+"([^"]+)"\s+(\w+)(?:\s+"([^"]*)")?\)', head):
        print(f"  {m.group(1):>3} {m.group(2):<12} {m.group(3):<8} {m.group(4) or ''}")

    net_map = {}
    for nid, nname in re.findall(r'\(net (\d+) "([^"]*)"\)', text):
        i = int(nid)
        if i not in net_map:
            net_map[i] = nname
    if not net_map:
        # KiCad 9/10: pads often store (net "NAME") without numeric table id
        seen: set[str] = set()
        for nname in re.findall(r'\(net "([^"]*)"\)', text):
            if nname not in seen:
                seen.add(nname)
                net_map[len(net_map)] = nname
    print(f"\n=== Nets: {len(net_map)} unique ===")
    powerish = [
        (i, n)
        for i, n in sorted(net_map.items(), key=lambda kv: kv[1])
        if re.search(r"VDD|VSS|GND|VSYS|VBUS|BAT|\+|VIN|3V3|5V|MCLR|PGD|PGC", n, re.I)
    ]
    print("Power / programming-like nets:")
    for i, n in powerish[:80]:
        print(f"  [{i}] {n}")

    # Footprints: scan each (footprint occurrence with limited window
    print("\n=== Footprints ===")
    fps = []
    for m in re.finditer(r'\(footprint "', text):
        window = text[m.start() : m.start() + 4000]
        # top-level footprints have layer early
        layer_m = re.search(r'\(layer "([^"]+)"\)', window)
        ref = first_prop_near(window, "Reference")
        val = first_prop_near(window, "Value")
        at_m = re.search(r"\(at ([0-9.-]+) ([0-9.-]+)(?: ([0-9.-]+))?\)", window)
        dnp = bool(re.search(r"\(dnp\s+yes\)", window[:900]))
        if ref:
            fps.append(
                dict(
                    ref=ref,
                    val=val or "",
                    layer=layer_m.group(1) if layer_m else "?",
                    at=(float(at_m.group(1)), float(at_m.group(2))) if at_m else None,
                    dnp=dnp,
                )
            )

    print(f"count={len(fps)}")
    prefixes = Counter()
    for f in fps:
        m = re.match(r"[A-Za-z]+", f["ref"])
        prefixes[m.group(0) if m else "?"] += 1
    print("by prefix:", dict(sorted(prefixes.items(), key=lambda kv: -kv[1])))

    focus = [x.strip() for x in args.refs.split(",") if x.strip()]
    if focus:
        print("\n=== Focus footprints ===")
        for f in fps:
            if f["ref"] in focus:
                print(f"  {f['ref']:<8} {f['val']:<20} layer={f['layer']} at={f['at']} dnp={f['dnp']}")
    else:
        print("\n=== ICs / connectors / transistors ===")
        for f in sorted(fps, key=lambda z: z["ref"]):
            if re.match(r"^(U|J|Q|SW|D)\d", f["ref"]):
                print(f"  {f['ref']:<8} {f['val']:<20} layer={f['layer']} at={f['at']} dnp={f['dnp']}")

    # Edge.Cuts: only gr_line / gr_rect / gr_arc blocks with Edge.Cuts
    xs: list[float] = []
    ys: list[float] = []
    for kind in ("gr_line", "gr_rect", "gr_arc", "gr_circle"):
        for m in re.finditer(rf"\({kind}\b", text):
            block = text[m.start() : m.start() + 800]
            if 'Edge.Cuts' not in block:
                continue
            for x, y in re.findall(
                r"\((?:start|end|center|mid) ([0-9.-]+) ([0-9.-]+)\)", block
            ):
                xs.append(float(x))
                ys.append(float(y))

    if xs and ys:
        print("\n=== Edge.Cuts bbox ===")
        print(f"  x: {min(xs):.3f} .. {max(xs):.3f}  ({max(xs) - min(xs):.3f} mm)")
        print(f"  y: {min(ys):.3f} .. {max(ys):.3f}  ({max(ys) - min(ys):.3f} mm)")
    else:
        print("\n=== Edge.Cuts bbox: not found ===")

    n_seg = text.count("(segment")
    n_via = text.count("(via")
    n_zone = text.count("(zone")
    print("\n=== Geometry counts ===")
    print(f"  segments={n_seg} vias={n_via} zones={n_zone}")


if __name__ == "__main__":
    main()
