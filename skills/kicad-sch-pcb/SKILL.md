---
name: kicad-sch-pcb
description: "Analyze KiCad schematics and PCBs as text S-expressions."
version: 1.0.0
author: MiMo Desktop export
license: MIT
platforms: [linux, macos, windows]
metadata:
  hermes:
    tags: [KiCad, Schematic, PCB, Netlist, Hardware, EDA, Eeschema, Pcbnew]
---

# KiCad Schematic & PCB Reader

Read and analyze KiCad projects as **text S-expression** files without opening the GUI. Recover connectivity, list parts, debug power/ICSP issues, and summarize PCB placement. Does not write new CAD drawings.

> **EProject 内置技能（开箱即用）**：本技能随 EProject 发版（仓库源文件 `skills/kicad-sch-pcb/`），
> 启动内置 AI Agent 时会自动同步到 `%USERPROFILE%\.eproject-mimocode\config\skills\kicad-sch-pcb\`，
> 所以侧栏 AI 默认就具备原理图/PCB 分析能力。**脚本路径**统一用 `${SKILL}` 表示技能目录：
> 装好后是 `%USERPROFILE%\.eproject-mimocode\config\skills\kicad-sch-pcb`；在仓库内调试时是 `skills/kicad-sch-pcb`。

## When to Use

- User mentions KiCad, `kicad_sch`, `kicad_pcb`, eeschema, pcbnew, 原理图, PCB, 网表, ICSP, 电源路径
- Need to read/debug a hardware project, check wiring, find why a net is wrong, or summarize a board
- Debug power paths, charger configs, ICSP/programming failures, hierarchical sheet name mismatches

**Don't use for:** drawing new schematics/PCBs from scratch, or GUI-only KiCad workflows.

## Prerequisites

- Python 3 (stdlib only — no pip installs)
- A KiCad 6–10 project containing `.kicad_sch` / `.kicad_pcb` text files
- Run scripts via the shell tool:
  `python ${SKILL}/scripts/parse_sch_nets.py <sheet.kicad_sch>`

Bundled scripts are the source of truth for coordinate math; prefer them over ad-hoc regex on pins.

## Quick Reference

（`${SKILL}` = 仓库内 `skills/kicad-sch-pcb`，或装好后的 `%USERPROFILE%\.eproject-mimocode\config\skills\kicad-sch-pcb`）

| Task | Command |
|------|---------|
| Extract nets | `python ${SKILL}/scripts/parse_sch_nets.py path/to/sheet.kicad_sch` |
| Focus nets/parts | `python ${SKILL}/scripts/parse_sch_nets.py sheet.kicad_sch --focus U15,Q5,VBUS` |
| Hierarchical root | `python ${SKILL}/scripts/parse_root_sheets.py root.kicad_sch` |
| PCB overview | `python ${SKILL}/scripts/parse_pcb_summary.py board.kicad_pcb --refs U15,J5` |
| Geometry near a point | `python ${SKILL}/scripts/check_wire_junctions.py sheet.kicad_sch --near 86.36,78.74 --radius 15` |
| Box dump (wires/junctions) | `python ${SKILL}/scripts/check_wire_junctions.py sheet.kicad_sch --dump 70,20,130,100` |
| Are pins one net? | `python ${SKILL}/scripts/check_wire_junctions.py sheet.kicad_sch --expect U15.1,L7.2,D6.2` |
| Full hop-over / T-join audit | `python ${SKILL}/scripts/check_wire_junctions.py sheet.kicad_sch --crossings --tjoins` |

## Procedure

### 1. Inventory the project

From the project root (directory containing `.kicad_pro` / `.kicad_sch`), list schematic and board files (`search_files` with pattern `*.kicad_sch`, `*.kicad_pcb`, `*.kicad_pro`).

Identify:

- Root sheet (usually same basename as `.kicad_pro`)
- Child sheets (hierarchical)
- PCB file (often same basename + `.kicad_pcb`)

**Done when:** root sheet, child sheets, and PCB file are named.

### 2. Read schematic connectivity

```bash
python ${SKILL}/scripts/parse_sch_nets.py path/to/sheet.kicad_sch --focus U15,Q5,VBUS,VSYS,BAT
```

Expected output:

- Non-power symbols with ref/value/lib_id/position
- Local / hierarchical / global labels
- Nets as lists of `REF.PIN pinname @ (x,y)`

**Important — coordinate transform:** the script already applies KiCad’s library Y-up → schematic Y-down flip, then rotation, then mirror. Do **not** re-implement a naive `y0+py` transform; that swaps top/bottom pins and invents fake shorts.

**Done when:** you can state which refs share each focused net.

### 3. Hierarchical root sheet

To see how child sheets are wired (and catch PGD/PGC-style name mismatches):

```bash
python ${SKILL}/scripts/parse_root_sheets.py root.kicad_sch
```

Use the `Connected sheet-pin groups` and `Possible hierarchical name mismatches` sections when debugging cross-sheet signals.

**Done when:** cross-sheet nets and any name mismatches are listed.

### 4. PCB overview

```bash
python ${SKILL}/scripts/parse_pcb_summary.py board.kicad_pcb --refs U15,J5,Q5
```

Reports layers, power-like nets, footprint inventory, Edge.Cuts bbox, track/via/zone counts, and optional detailed refs.

**Done when:** board size and placement side of key refs are known.

### 5. Wire crossings / missing junctions (geometry)

`parse_sch_nets.py` recovers nets but does **not** say *why* two pins look wired yet sit on different nets. When the user points at a crossing, or a power path is wrongly open:

```bash
# Geometry around a point the user pointed at
python ${SKILL}/scripts/check_wire_junctions.py display.kicad_sch --near 86.36,78.74 --radius 15

# Are these pins really one net? Exit 1 means different nets
python ${SKILL}/scripts/check_wire_junctions.py display.kicad_sch --expect U15.1,L7.2,D6.2
```

KiCad connectivity rules (do not mis-read hops as shorts):

| Geometry | Connected? |
|----------|------------|
| Shared wire endpoints | Yes |
| Wire end on another wire’s middle (T-join) | Yes (junction optional) |
| Two wire interiors cross **without** junction | **No** (normal “hop over”) |
| Two wire interiors cross **with** junction | Yes |

A crossing without a junction is only an error when that point **should** join (boost SW node, rail tee, etc.). Confirm with `--expect` / `parse_sch_nets.py --focus` before calling it a bug. Exit code 1 from `--expect` means those pins are on different nets.

**Done when:** either confirmed open net + candidate junction coordinate, or confirmed hop-over (not a bug).

### 6. Domain checks (power / battery / programming)

Cross-reference nets from steps 2–3:

| Area | What to verify |
|------|----------------|
| Power path | Input connectors → FETs/diodes → charger PMIC → SYS rail; OR-ing FETs gate levels |
| Charger config | Current-limit / SEL / PROG pins; input bulk caps (not only 100nF) |
| Bypass parts | 0Ω jumpers that short a PMIC (e.g. IN–OUT bypass) and assembly notes in schematic text |
| ICSP | Jx pinout MCLR/VDD/GND/PGD/PGC; RB6/RB7; loads on PGD/PGC (UART, USB-UART, expansion) |
| Multiplexed pins | Labels like `PGD_UART_RX_ENCA` mean ICSP shares pins with app circuits |
| Shared root nets | USB-UART (MCP2221 etc.) driving the same nets as ICSP through series R |

## Report Style

1. State the **net topology** recovered from the schematic (ASCII flow is enough).
2. Point to **exact refs** (`U15.IN`, `R60`, `J5.4`) and file names.
3. Separate **confirmed wiring** from **hypotheses**.
4. Give **bench verification** steps (measure X, lift R, unplug Y).
5. Do **not** edit schematics/PCB unless the user asks.

## Examples

**User:** “不插电池会掉电，帮我查电源”
→ `parse_sch_nets.py 01_power_input.kicad_sch --focus MCP73871,VBUS,VSYS,BAT,X2`
→ Trace IN/OUT/VBAT, SEL/PROG straps, bypass X2 note → explain load-sharing vs 100mA input limit.

**User:** “PIC 能识别但下载失败”
→ `parse_sch_nets.py 03_mcu_core_sch.kicad_sch --focus J5,PGD,PGC,MCLR,RB6,RB7`
→ `parse_root_sheets.py root.kicad_sch`
→ Find PGD/PGC multiplexed with UART/encoder and series R to USB-UART.

**User:** “板子多大、MCU 在哪层”
→ `parse_pcb_summary.py board.kicad_pcb --refs U4`
→ Edge.Cuts bbox + footprint layer.

**User:** “箭头这里两根线是不是应该连上？”
→ `check_wire_junctions.py sheet.kicad_sch --near <x,y> --radius 15`
→ `check_wire_junctions.py sheet.kicad_sch --expect U15.1,L7.2,D6.2`
→ If FAIL, the CANDIDATE crossing is the missing junction coordinate.

## Pitfalls

| Symptom | Cause | Fix |
|---------|-------|-----|
| Pins appear on wrong side of IC | Forgot Y-flip in custom code | Use bundled `transform()` / script |
| Labels not on nets | Label mid-wire, parser only joined endpoints | Scripts densify wires; keep that behavior |
| Empty focus nets | Wrong sheet file | Check root `Sheetfile` property |
| PCB script slow or huge output | Full PCB is multi-MB | Use `--refs`; avoid dumping every net |
| Hierarchical signal “missing” | Child pin name typo (`PGC_` vs `PGD_`) | `parse_root_sheets.py` mismatch heuristic |
| Two pins look wired but are different nets | Crossing without junction (hop-over) | `--expect …` then place Junction at CANDIDATE |
| `check_wire_junctions` lists many crossings | Normal hop-overs, not all bugs | Only fix when `--expect` says the net is open |
| `python: command not found` | Python 3 没装或不在 PATH | 让用户装 Python 3，或试 `py -3 …`（Windows 启动器） |

## Verification

- Nets report includes the refs the user cares about (not empty `--focus`)
- Board bbox / layer answers match `parse_pcb_summary.py`
- Any “should be shorted” claim is backed by `--expect` exit code, not visual wire crossing
- Schematic `text` blocks (Chinese notes like “不装 X2”) were read as assembly constraints
- PCB `Reference` properties used as ground truth for placement side (`F.Cu` vs `B.Cu`)

## Reference

Format notes (coordinate transform, S-expression shapes, net recovery algorithm): `references/kicad-format-notes.md` in this skill directory.
