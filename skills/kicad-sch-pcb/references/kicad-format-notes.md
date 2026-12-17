# KiCad file format notes (sch / pcb)

## Schematic (`.kicad_sch`)

- Top node: `(kicad_sch (version …) (generator "eeschema") …)`
- Placed parts: `(symbol (lib_id "Lib:Part") (at x y rot) [(mirror x|y)] (property "Reference" "U1") …)`
- Library pin definitions: `(lib_symbols (symbol "Lib:Part" … (symbol "Lib:Part_1_1" (pin … (at lx ly lang) (name …) (number …)))))`
- Wires: `(wire (pts (xy x1 y1) (xy x2 y2)))`
- Labels: `(label "NAME" (at x y))`, `(hierarchical_label …)`, `(global_label …)`
- Power symbols: `lib_id` starts with `power:`; `Value` is the net name (`GND`, `+3V3`, …)
- Assembly notes: `(text "…" (at x y))` — often Chinese fab notes; treat as real constraints

### Coordinate transform (critical)

Symbol library space is **Y-up**. Schematic sheet space is **Y-down**.

For angle 0, no mirror:

```text
x_abs = x0 + lx
y_abs = y0 - ly
```

General: Y-flip local `(lx, -ly)`, rotate by instance angle (screen CCW), then mirror (`y` flips X, `x` flips Y), then translate by `(x0,y0)`.

Getting this wrong swaps IC top/bottom pins and creates false net merges.

### Net recovery algorithm (bundled scripts)

1. Densify each wire into ~0.25mm steps and union-find points.
2. Place every symbol pin absolute via transform.
3. Union pin points to nearest wire/label/power point within ~0.5–0.6mm.
4. Attach label text / power Value as net names.
5. Group pins by UF root.

Mid-wire labels must attach — densification is required.

### Junctions and crossings (critical)

KiCad eeschema connectivity:

- **Shared wire endpoints** → connected (no junction required).
- **T-join** (one wire’s endpoint lies on another wire’s interior) → connected; junction is the explicit mark when 3+ wires meet.
- **Interior × interior crossing without `(junction …)`** → **not connected** (the normal “hop over”).
- **Crossing with `(junction (at x y))`** → connected.

`(junction (at x y))` is a top-level sheet node next to `(wire …)`.

A missing junction on a crossing that *should* join (e.g. boost `SW` vs `L`/`D` anode) splits the net while the drawing *looks* continuous. Use `scripts/check_wire_junctions.py` (`--near` / `--expect` / `--crossings`) to locate the coordinate; do not treat every hop-over as an error.

## Root hierarchical sheet

- `(sheet (property "Sheetname" …) (property "Sheetfile" "child.kicad_sch") (pin "NAME" dir (at x y)))`
- Electrical connection between sheets is **by wires on the root**, not by matching pin names alone.
- Two child pins may have **different names** (`PGC_UART_TX_ENCB` vs `PGD_UART_TX_ENCB`) yet be wired together — or silently open if names differ and no wire exists. Always dump root groups when debugging multiplexed buses.

## PCB (`.kicad_pcb`)

- Layers listed early: `(0 "F.Cu" signal) (2 "B.Cu" signal) …` (KiCad 9/10 may renumber; read the file, don’t assume)
- Footprints: `(footprint "Lib:Name" (layer "F.Cu"|"B.Cu") … (property "Reference" "U15") …)`
- Nets: `(net <id> "<name>")` table plus pad `(net id name)`
- Tracks: `(segment …)`, vias: `(via …)`, pours: `(zone …)`
- Board outline: graphics on `Edge.Cuts`

File can be multi-MB; stream/regex with balanced-paren extractors rather than loading every property into objects.

## Common engineering traps in real boards

1. **PMIC input current limit straps** (SEL/PROG) set with resistors to GND — battery path “works”, USB-only browns out.
2. **0Ω bypass** around a charger/power-path IC — silkscreen note says DNP when IC is stuffed.
3. **ICSP pins multiplexed** with UART/encoder — detection works, programming fails under load.
4. **USB-UART** (MCP2221/CH340/…) tied through series R to PGD/PGC — unplug USB during program.
5. **Hierarchical label typos** on PGD/PGC — expansion sheet disconnected from MCU sheet.
6. **Input bulk cap only 100nF** on a charger IN pin — unstable under load steps.
