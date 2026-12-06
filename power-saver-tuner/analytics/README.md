# Power Saver Tuner Analytics

Interactive, self-contained HTML dashboard generator and analysis UI for `benchmark.py` reports (`ab` v1/v2, `sweep` v2, and `current` modes).

**Live Dashboard:** [Open interactive dashboard on GitHub Pages](https://fabogit.github.io/arch-install/power-saver-tuner/analytics/dashboard.html) (or open [`dashboard.html`](dashboard.html) locally).

## Directory Layout

```text
analytics/
├── .gitignore            # Ignores bytecode, raw *.log, and archived reports/*.html; keeps runs/*.json and dashboard.html tracked
├── README.md             # Usage, schema notes, and test instructions
├── dashboard.py          # CLI generator, discovery, HTML merger, and report archiver
├── dashboard.html        # Latest generated self-contained browser dashboard
├── templates/
│   └── index.html        # HTML shell with DOM generation timestamp metadata & badge
├── static/
│   ├── app.js            # Client-side hydration, SVG charts, Pareto, simulator, anomalies
│   ├── base.css          # Shared layout & typography rules
│   └── browser-theme.css # Light/dark CSS tokens and offline layout fallback
├── runs/                 # Drop *.json runs & *.log files here (<YYYYMMDD-HHMMSS>-<host>-<purpose>.{json,log})
├── reports/              # Archived historical dashboard-<YYYYMMDD-HHMMSS>.html snapshots
└── tests/
    ├── test_dashboard.py # Python stdlib unittest suite
    └── test_app.js       # Node.js client JS & DOM verification
```

## Run Naming & Storage

Both `../benchmark.py` and `../run-sweep.sh` generate self-classified filenames matching:

```text
<YYYYMMDD-HHMMSS>-<hostname>-<purpose>.json
<YYYYMMDD-HHMMSS>-<hostname>-<purpose>.log
```

Where `<purpose>` is `ab`, `cpu-sweep`, `gpu-sweep`, `sweep`, or `current`. All runs can live directly in the single flat `analytics/runs/` folder sorted chronologically without collisions, while `../run-sweep.sh` copies retrieved sweeps straight into `analytics/runs/`. Nested subdirectories and legacy `benchmark-*.json` / `cpu-sweep.json` filenames remain supported as fallback.

## Quick Start

Generate or update `analytics/dashboard.html` using default discovery (`analytics/runs/` recursively for any `*.json` report):

```bash
./analytics/dashboard.py
```

By default:
- Reads `templates/` and `static/` and bundles everything into a single self-contained HTML file with no external runtime dependencies beyond the optional Tailwind script.
- Preserves nested subdirectories inside run names if present while keeping flat `<YYYYMMDD-HHMMSS>-<host>-<purpose>.json` names clean and self-describing.
- Reconciles APU SoC vs Discrete GPU classification across datasets sharing a `hostname` so partial sweeps without `mt` (`gpu-sweep`) inherit the host's proven MT classification.
- Embeds the generation timestamp into `<html data-generated-at="...">`, `<meta name="generated-at" content="...">`, and `<time id="generated-at-badge">` in the header.
- Preserves history: if `analytics/dashboard.html` already exists and the dataset payload changed (`--archive-policy on-data-change`), it copies the previous snapshot into `analytics/reports/dashboard-<YYYYMMDD-HHMMSS>.html` before writing the new file atomically.

## Common Workflows

### Adding new runs to an existing dashboard

Place new `*.json` benchmark or sweep files in `analytics/runs/` (`../run-sweep.sh` stores them there automatically) and run:

```bash
./analytics/dashboard.py
```

If some older runs (for instance from another machine) are only stored inside the existing HTML report and their raw JSON files are not on disk, merge them forward:

```bash
./analytics/dashboard.py --merge-existing
```

You can also pass previous `.html` dashboards directly alongside new `.json` files; matching `(filename, timestamp, hostname)` entries are deduplicated with later inputs taking precedence:

```bash
./analytics/dashboard.py analytics/dashboard.html analytics/runs/new-run.json
```

### Drag-and-drop in the browser

Open `analytics/dashboard.html` locally in any browser and drop additional `*.json` benchmark/sweep files onto the page (or click `+ Load JSON`) to inspect and compare runs immediately without regenerating files. Host-level APU/dGPU reconciliation runs dynamically in the browser too.

## Dashboard Interface (6 Pages + Interactive Glossary)

The generated single-file SPA organizes navigation through a collapsible left sidebar (`Menu & Runs` on mobile) with a hierarchical `System -> Run` Explorer (`All`, `CPU`, `GPU`, `A/B` filters, `BAT`/`AC`/`Wall` indicators) and hash state persistence (`#page=...&run=...`):

1. **Fleet Summary**: Cross-system verdict cards (`Arch`, `fabo-um690`, `garuda`) highlighting optimal CPU frequency sweet spots (minimum EDP), Battery vs AC behavior, GPU DPM recommendations, and multi-run stability.
2. **Run Overview**: Executive summary banner, KPI cards with clickable `?` term links, hardware physics insights, and proportional mini-bar operating tables.
3. **Efficiency & Pareto**: Interactive Pareto frontier (with directional optimal-zone guides, Sweet Spot ★ marker, clickable legend filtering, and plain-language readings), frequency cap curve, and EDP vs thermal (`75 °C` / `90 °C`) trade-off bars.
4. **GPU & Idle**: Dedicated comparison of isolated AMDGPU DPM (`auto` vs `low`) idle savings and burst latency (`p50`/`p95`) impact across machines.
5. **Battery Lab**: Interactive external platform overhead (`P_ext`) simulator with real-battery (`bat_j`) implied overhead comparison.
6. **Compare & Diagnostics**: Type-safe cross-run presets (`Latest CPU / Host`, `Latest GPU / Host`, per-host CPU sweeps), repetition strip plots, anomaly audit, filterable raw run table, and CSV export.

Clicking `?` next to any metric or opening `? Glossary` launches a searchable Metric & Physics Glossary explaining `RAPL`, `AMDGPU PPT`, `EDP`, `Pareto`, `Race-to-Idle`, `nonlin`, `base`, `boost`, `EPP`, `gpu_dpm`, `P_ext`, `Tctl`, and `bat_j`.

### CLI Options

- `inputs`: benchmark/sweep JSON files, previously generated dashboard HTML files, or directories.
- `-r, --recursive`: recursively scan explicit input directories for `*.json`.
- `--out PATH`: output HTML path (default: `analytics/dashboard.html`).
- `--target {browser,artifact}`: `browser` includes fallback `:root` / `data-theme="dark"` CSS and Theme button; `artifact` relies on host theme CSS variables.
- `--title TEXT`: custom page heading and `<title>`.
- `--allow-empty`: emit an empty drag-and-drop dashboard shell instead of exiting with code `2` when no inputs are found.
- `--merge-existing`: merge datasets currently embedded in `--out` with newly discovered inputs.
- `--archive-policy {on-data-change,always,never}`: archive previous `--out` snapshot before overwriting (default: `on-data-change`).
- `--archive-dir PATH`: directory for archived HTML snapshots (default: `analytics/reports/`).

## Running Tests

```bash
python3 -B -m unittest discover -s analytics/tests -v
node analytics/tests/test_app.js
```

## Related Documentation

- [Benchmark Results Summary](../docs/benchmark-results.md): consolidated findings across Laptop (`7840U`), Mini PC (`6900HX`), and Desktop (`3700X` + `RX 9070`).
- [Technical Code Review](../docs/code-review.md): daemon architecture, `power-profiles-daemon` 0.30 ownership boundaries, and resolved/open engineering items.
