# Crustrusk web configurator

A small, dependency-free web app for assembling a Crustrusk half from the
column, thumb and peripheral PCBs in this repository.

## Run it

The app is plain HTML/CSS/JS. From the repository root:

```bash
python3 -m http.server 8000
# open http://localhost:8000/configurator/
```

Opening `configurator/index.html` directly also works in most browsers. A local
server is recommended so `localStorage` and clipboard access behave normally.

## What it does

- **Drag and drop** a module onto a `COL0`–`COL7` connector, or click a module
  to auto-place it. `COL0` is the thumb; `COL1` is the innermost finger column.
  Thumbs auto-place on `COL0`, finger columns fill from `COL1` outward.
- **Palette tabs** for regular columns, asymmetric columns, thumbs and
  peripherals. Each section can be collapsed for faster browsing.
- **Mirror toggle** on thumb and asymmetric-column modules. Thumb PCBs are
  left-hand orientation by default; mirror one when you need the opposite
  hand or an asymmetric/Hummingbird-style build.
- **Presets** for the default 3×5+3 (36-key) build, Corne, Lily58-style,
  Sofle-style, Sweep-style, Hummingbird (30-key) and an asymmetric Corne
  (46-key) build.
- **Live pin map** for the RP2040-Zero, including the shared `SCK` / `COL7`
  pin, split pins and the 8-pin peripheral connector.
- **Vial layout preview** that draws the generated `vial.json` coordinates,
  labelled `row,col`, so you can check key placement and mirroring. Thumbs
  default to the rule “second thumb key on the innermost alpha column”.
  Each placed module has two-line X/Y preview-offset controls on its board
  slot (with −/+ nudge buttons); these shift that module in the Vial preview
  and exported `vial.json` without changing the matrix.
- **Checks** for connector row capacity, `COL7` + `SCK` peripherals, MPEX8
  matrix-row conflicts, connector mismatches and thumb/column placement.
- **Exports a modern vial-qmk package**: `keyboard.json`, keyboard-level
  `config.h` / `rules.mk`, `keymaps/vial/config.h`, `keymaps/vial/rules.mk`,
  `keymaps/vial/keymap.c`, `keymaps/vial/vial.json`, plus `install.py` and an
  install README. Download all files directly into
  `vial-qmk/keyboards/crustrusk/`, then run `python3 install.py` there;
  it moves the prefixed files into `config.h`, `rules.mk` and
  `keymaps/vial/*`, leaving `keyboard.json` in place.
- **Split-ready output**: `keyboard.json` doubles the matrix rows for both
  halves; the keymap and Vial layout include both halves.
- **Build data import/export** as JSON (`Save build` / `Import` in the top
  bar, or the Build data row in the Export tab). This includes the per-module
  preview offsets.
- **Mirror preview** for checking both halves of the split.
- State is saved in `localStorage`; **Reset** clears it.

## Module licenses

The column, thumb and peripheral boards are a mix of original Crustrusk
designs and layouts adapted from other open-source keyboards. Each adapted
module keeps the license of its original project; check the source repository
before redistributing a PCB or a modified version. A per-module license table
is planned for the repository root.

## Module catalog

`modules.js` is generated from the actual KiCad boards so key positions and
matrix rows match the PCBs:

```bash
# from the repository root
python3 configurator/generate-modules.py
```

The generator reads `pcb/*/*.kicad_pcb`, normalises switch positions to a 1u
grid and takes each key's matrix row from its `SW-<column>-<row>` reference.
To add a new board, add its folder name to `META` in
`configurator/generate-modules.py` and re-run the generator.

`data.js` contains the main-board facts (row/column pins, connector pinouts,
presets). Keep it in sync with `pcb/main_board/main_board.kicad_pcb` and the
schematic if the hardware changes.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Layout and panel structure |
| `style.css` | Dark theme, responsive board/palette/sidebar layout |
| `data.js` | Main-board pin map, connectors and presets |
| `modules.js` | Generated catalog of column/thumb/peripheral PCBs |
| `app.js` | Placement logic, pin checks, rendering and exports |
| `generate-modules.py` | Regenerates `modules.js` from `pcb/` |
