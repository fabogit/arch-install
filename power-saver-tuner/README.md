# Power Saver Tuner

Unified, event-driven AMD CPU and GPU power management daemon for `power-profiles-daemon` (`power-saver`, `balanced`, `performance`). It pairs a fail-closed Python daemon and companion systemd unit with empirically calibrated presets in `configs/`, while supporting automatic zero-config defaults via ACPI CPPC and `sysfs` whenever `/etc/power-saver-tuner.conf` is omitted.

---

## Prerequisites

- **Packages:**
  - `python` (Python 3 standard library only — zero external PyPI dependencies)
  - `glib2` (provides `gdbus` for system D-Bus signal monitoring)
  - `systemd` (provides `busctl` and service lifecycle supervision)
  - `power-profiles-daemon` (`0.30+` recommended)
- **Kernel & Firmware:**
  - `amd-pstate-epp` active (`amd_pstate=active` kernel parameter and ACPI CPPC enabled in BIOS/UEFI, especially important on AM4/Zen 2 boards).
  - `amdgpu.ppfeaturemask` kernel parameter is **only** required if you configure manual `GPU_SCLK_LIMIT_*` or `GPU_MCLK_LIMIT_*` state masks (not needed for `low`/`auto` `power_dpm_force_performance_level`).

---

## Files & Presets

### Root & Subdirectories
* [`power-saver-tuner.py`](power-saver-tuner.py): Unified daemon and CLI tool supporting fail-closed config validation, `--dry-run`, one-shot `--apply`/`--reapply`, D-Bus monitoring, `SIGHUP` reload, and built-in zero-config defaults.
* [`power-saver-tuner.service`](power-saver-tuner.service): Companion systemd service unit installed in `/etc/systemd/system/` (`WantedBy=power-profiles-daemon.service`, `Restart=always`, `ExecReload=/bin/kill -HUP $MAINPID`, `RuntimeDirectory=power-saver-tuner`).
* [`deploy.sh`](deploy.sh): One-command local/SSH deployment script (`laptop`, `desktop`, `mini-pc`, or `all`) with CPU hardware guard (`--force-host` override), pre-restart SHA-256 + `--validate-config` checks, legacy `resume.service` cleanup, and post-restart health check.
* [`diagnose.py`](diagnose.py): Standalone hardware and power telemetry collector (static CPU/CPPC/AMDGPU snapshot, idle + load frequency/RAPL/temperature sampling, and `--test-profiles` sweep).
* [`benchmark.py`](benchmark.py): Fixed-work (`st`, `mt`) and fixed-rate (`burst`) A/B and frequency/GPU sweep energy benchmark, writing `<YYYYMMDD-HHMMSS>-<hostname>-<purpose>.json` datasets.
* [`run-sweep.sh`](run-sweep.sh): Orchestrator that runs CPU + GPU sweeps locally or over SSH with idle inhibition and stores outputs directly in `analytics/runs/`.
* [`test-resume-remote.sh`](test-resume-remote.sh): Remote S3 suspend/resume verification helper (`rtcwake -m mem`) for checking native `amd-pstate-epp` and `amdgpu` state retention without a separate resume unit.
* [`tests/`](tests/): Standard-library `unittest` suites testing `power-saver-tuner.py` ([`tests/test_tuner.py`](tests/test_tuner.py)) and `benchmark.py` CPPC/sweep helpers ([`tests/test_benchmark.py`](tests/test_benchmark.py)) against isolated fake `sysfs` trees.
* [`analytics/`](analytics/README.md): Interactive HTML dashboard generator (`analytics/dashboard.py`), tracked self-contained dashboard ([Live Dashboard](https://fabogit.github.io/arch-install/power-saver-tuner/analytics/dashboard.html) · [`analytics/dashboard.html`](analytics/dashboard.html)), benchmark JSON archive (`analytics/runs/*.json`), and dashboard tests. (`analytics/reports/*.html` archives and raw `analytics/runs/*.log` are git-ignored; regenerate `analytics/dashboard.html` anytime with `./analytics/dashboard.py`.)
* [`docs/`](docs/): Technical architecture audit ([`docs/code-review.md`](docs/code-review.md)) and consolidated 3-machine energy benchmark report ([`docs/benchmark-results.md`](docs/benchmark-results.md)).

### Configuration Reference & Per-Machine Presets (`configs/`)
* [`configs/example.conf`](configs/example.conf) — Full fail-closed configuration syntax and documented zero-config defaults.
* [`configs/desktop.conf`](configs/desktop.conf) — **Garuda Linux Desktop** (AMD Ryzen 7 3700X, no iGPU + discrete AMD Radeon RX 9070): sets `LIMIT_FREQ_POWER_SAVER=3200000`, `LIMIT_FREQ_BALANCED=none` (resolves to `3.60 GHz` base clock with boost disabled), `LIMIT_FREQ_PERFORMANCE=4200000` (boost enabled), and forces the RX 9070 to `low` in Power Saver (`auto` otherwise).
* [`configs/laptop.conf`](configs/laptop.conf) — **Framework Laptop 13** (Arch Linux, AMD Ryzen 7 7840U Phoenix APU + Radeon 780M iGPU): uses `LIMIT_FREQ_POWER_SAVER=2200000`, `LIMIT_FREQ_BALANCED=2800000` (boost disabled in both), `LIMIT_FREQ_PERFORMANCE=4600000` (boost enabled), and `GPU_PERF_LEVEL_*=none` (empirical sweeps showed 0% gain from `GPU=low` on Radeon 780M).
* [`configs/mini-pc.conf`](configs/mini-pc.conf) — **Minisforum UM690 Mini PC** (AMD Ryzen 9 6900HX Rembrandt APU + Radeon 680M iGPU): uses `LIMIT_FREQ_POWER_SAVER=2200000` (`GPU=low`), `LIMIT_FREQ_BALANCED=2800000` (boost disabled in both, `GPU=auto`), and `LIMIT_FREQ_PERFORMANCE=4600000` (boost enabled, `GPU=auto`).

---

## Profile Behaviors and Empirical Measurements

All active profile caps below come from the fixed-work energy benchmarks consolidated in [`docs/benchmark-results.md`](docs/benchmark-results.md).

### Desktop (Garuda — Ryzen 7 3700X + Radeon RX 9070)

| Parameter / Metric | Power Saver | Balanced | Performance |
| :--- | :--- | :--- | :--- |
| **CPU Scaling Driver / Governor (PPD 0.30)** | `amd-pstate-epp` / `powersave` | `amd-pstate-epp` / `powersave` | `amd-pstate-epp` / `performance` |
| **CPU EPP Profile (PPD 0.30)** | `power` | `balance_performance` | `performance` |
| **CPU Min / Max Frequency (`scaling_*`)** | `560 MHz` / **3.20 GHz** (`3200000`) | `1.76 GHz` / **3.60 GHz** (`none` + boost off) | `1.76 GHz` / **4.20 GHz** (`4200000`) |
| **CPU Core Boost** | Disabled (`yes`) | Disabled (`yes`) | Enabled (`no`) |
| **Measured CPU Energy & Thermal Highlights** | MT `372.3 J` / `7.99 s` / `51.8 °C`; ST `157.3 J` / `6.24 s` | Idle `22.53 W`; ST `129.2 J` / `4.94 s`; MT `387.2 J` (`−30%` vs boost) / `55.5 °C` | ST `142.1 J` / `5.22 s` / `44.2 °C` (`−14.6%` J, `−8.9 °C` vs `4.43 GHz`); MT `7.74 s` / `64.6 °C` |
| **AMDGPU DPM Level (RX 9070)** | **`low`** | `auto` | `auto` |
| **Measured GPU Power (Active Display)** | **`33.0 W`** idle & burst (`−7.7` to `−10.3 W` saved vs `auto`) | `~40.9 W` idle, dynamic up to `2.52 GHz` sclk / `330 W` cap | Dynamic up to `2.52 GHz` sclk / `1.258 GHz` mclk / `330 W` cap |

### Laptop (Framework 13 — Ryzen 7 7840U + Radeon 780M)

| Parameter / Metric | Power Saver | Balanced | Performance |
| :--- | :--- | :--- | :--- |
| **CPU Scaling Driver / Governor (PPD 0.30)** | `amd-pstate-epp` / `powersave` | `amd-pstate-epp` / `powersave` | `amd-pstate-epp` / `performance` |
| **CPU EPP Profile (PPD 0.30)** | `power` | `balance_power` (bat) / `balance_performance` (AC) | `performance` |
| **CPU Min / Max Frequency (`scaling_*`)** | `419 MHz` / **2.20 GHz** (`2200000`) | `1.10 GHz` / **2.80 GHz** (`2800000`) | `1.10 GHz` / **4.60 GHz** (`4600000`) |
| **CPU Core Boost** | Disabled (`yes`) | Disabled (`yes`) | Enabled (`no`) |
| **Measured CPU Energy & Thermal Highlights** | Battery MT **`50.3 J`** / `3.62 s` / `42.4 °C`; ST `16.0 J` / `2.60 s` | AC ST `20.2 J` / `2.00 s` / `47.0 °C`; AC MT `62.6 J` / `2.86 s` / `57.1 °C` (vs `94.2 J` / `83.9 °C` boost) | AC ST `19.5 J` / `1.23 s` / `60.9 °C` (`−22.3%` J, `−11.4 °C` vs `5.13 GHz` boost); MT `1.86 s` / `88.5 °C` |
| **AMDGPU DPM Level (Radeon 780M)** | `none` (untouched) | `none` (untouched) | `none` (untouched) |

### Mini PC (Minisforum UM690 — Ryzen 9 6900HX + Radeon 680M)

| Parameter / Metric | Power Saver | Balanced | Performance |
| :--- | :--- | :--- | :--- |
| **CPU Scaling Driver / Governor (PPD 0.30)** | `amd-pstate-epp` / `powersave` | `amd-pstate-epp` / `powersave` | `amd-pstate-epp` / `performance` |
| **CPU EPP Profile (PPD 0.30)** | `power` | `balance_performance` | `performance` |
| **CPU Min / Max Frequency (`scaling_*`)** | `416 MHz` / **2.20 GHz** (`2200000`) | `1.10 GHz` / **2.80 GHz** (`2800000`) | `1.10 GHz` / **4.60 GHz** (`4600000`) |
| **CPU Core Boost** | Disabled (`yes`) | Disabled (`yes`) | Enabled (`no`) |
| **Measured CPU Energy & Thermal Highlights** | Idle `3.84 W`; MT **`190.4 J`** / `14.87 s` / `34.0 °C`; ST `59.9 J` | Idle `3.90 W`; ST `52.0 J` / `8.87 s` / `29.6 °C`; MT `215.5 J` (`−10.5%` vs `base`) / `36.5 °C` | ST `58.6 J` / `5.39 s` / `43.3 °C` (`−33.1%` vs `4.94 GHz` boost); MT `7.55 s` / `63.6 °C` |
| **AMDGPU DPM Level (Radeon 680M)** | **`low`** (`200 MHz` sclk / `1.00 GHz` mclk) | `auto` (up to `2.40 GHz`) | `auto` (up to `2.40 GHz`) |
| **Measured GPU / Burst Impact** | `burst` **`110.8–110.9 J`** (`−32%` vs `auto` `162.6–163.3 J`, `p95 ~67 ms`) | Dynamic scaling | Dynamic scaling |

> [!NOTE]
> **Ownership boundaries with `power-profiles-daemon` 0.30 (`amd-pstate-epp`):**
> `power-profiles-daemon` 0.30 natively manages `scaling_governor`, `energy_performance_preference`, `scaling_min_freq` (`cpuinfo_min_freq` in `power-saver`, `amd_pstate_lowest_nonlinear_freq` in `balanced`/`performance`), and default per-policy `boost` (`0` in `power-saver`, `1` in `balanced`/`performance`). To keep single ownership per `sysfs` node, `power-saver-tuner.py` does not write `scaling_governor` or EPP; it manages `scaling_max_freq`, explicit `boost` overrides (leaving global `cpufreq/boost` at `1` when per-policy nodes exist so PPD writes do not hit `-EINVAL`), and `amdgpu` DPM levels, lowering `scaling_min_freq` only when a target `scaling_max_freq` falls below the active floor.

---

## Installation & Quick Restore Guide

Enter the `power-saver-tuner` directory inside your cloned repository:
```bash
cd /path/to/arch-install/power-saver-tuner
```

### Automated One-Command Deploy (Recommended)
```bash
./deploy.sh laptop          # Deploy locally to Framework 13 (guard: CPU 7840U)
./deploy.sh desktop         # Deploy over SSH to 'garuda' (guard: CPU 3700X)
./deploy.sh mini-pc         # Deploy over SSH to 'mini-pc' (guard: CPU 6900HX)
./deploy.sh all             # Deploy sequentially to all 3 machines with final summary
./deploy.sh --dry-run all   # Validate configs locally and preview all deploy steps
./deploy.sh --force-host <target> [ssh-host]  # Override CPU hardware identity guard
```

`deploy.sh` checks `/proc/cpuinfo` against the expected preset before writing any system file, verifies SHA-256 checksums and `--validate-config` **before** restarting systemd, removes any legacy `/etc/systemd/system/power-saver-tuner-resume.service`, enables/restarts the companion unit (`power-profiles-daemon.service.wants`), and waits `2 s` to confirm `ActiveState=active`, `SubState=running`, `MainPID>0`, and `NRestarts=0`.

### Manual Installation Steps

#### 1. Install the Daemon and Companion Systemd Unit
```bash
sudo install -m 755 power-saver-tuner.py /usr/local/bin/power-saver-tuner.py
sudo install -m 644 power-saver-tuner.service /etc/systemd/system/power-saver-tuner.service
```

*(If upgrading from an older version that installed `power-saver-tuner-resume.service`, remove it with `sudo systemctl disable --now power-saver-tuner-resume.service && sudo rm -f /etc/systemd/system/power-saver-tuner-resume.service`.)*

#### 2. Install the Machine-Specific Configuration (Optional)
Choose **one** preset for your target machine (or omit `/etc/power-saver-tuner.conf` to use built-in zero-config defaults):
```bash
sudo install -m 644 configs/desktop.conf /etc/power-saver-tuner.conf  # Desktop (3700X + RX 9070)
sudo install -m 644 configs/laptop.conf /etc/power-saver-tuner.conf   # Laptop (7840U + 780M)
sudo install -m 644 configs/mini-pc.conf /etc/power-saver-tuner.conf  # Mini PC (6900HX + 680M)

# Validate before enabling or reloading:
python3 power-saver-tuner.py --validate-config --config /etc/power-saver-tuner.conf
```

#### 3. Enable & Reload Services
```bash
sudo systemctl enable --now power-profiles-daemon.service
sudo systemctl daemon-reload
sudo systemctl enable --now power-saver-tuner.service

# Reload configuration live without stopping the daemon (SIGHUP):
sudo systemctl reload power-saver-tuner.service
```

---

## Command-Line Interface (CLI)

| Option | Description |
| :--- | :--- |
| `--config PATH` | Path to config file (default: `/etc/power-saver-tuner.conf`) |
| `--delay SECONDS` | Optional finite non-negative delay before `--reapply` |
| `--dry-run` | Log planned `sysfs` writes (with post-boost frequency prediction) without writing or requiring root |
| `--validate-config` | Parse and validate the config file (exits `0` if valid, `2` on `ConfigError`) |
| `--apply {power-saver,balanced,performance}` | Apply settings for one profile once under lock and exit |
| `--reapply` | Query `ActiveProfile` over D-Bus (`busctl --json=short`) and reapply once |
| `--daemon` | Run in daemon mode monitoring D-Bus `PropertiesChanged` (default) |

Examples:
```bash
# Validate a preset without touching hardware
python3 power-saver-tuner.py --validate-config --config configs/desktop.conf

# Preview what switching to performance would write without root
python3 power-saver-tuner.py --dry-run --apply performance --config configs/laptop.conf

# Apply a profile once for interactive testing
sudo python3 power-saver-tuner.py --config configs/mini-pc.conf --apply balanced
```

---

## Hardware Diagnostics & Benchmarks

### Quick Telemetry (`diagnose.py`)
```bash
sudo python3 diagnose.py --out diag.log
sudo python3 diagnose.py --test-profiles --out diag.log
```

### Fixed-Work A/B & Sweep Benchmarks (`benchmark.py` & `run-sweep.sh`)
`benchmark.py` measures total energy in Joules (`J`) alongside completion time (`s`) or chunk latency (`p95_ms`) across four workloads: `idle` (average W), `burst` (fixed-rate 15 ms work chunks every 100 ms), `st` (single-threaded fixed work), and `mt` (all-core fixed work).

```bash
# Preview the run matrix without modifying hardware
sudo python3 benchmark.py --plan

# Default A/B campaign (tuner ON vs OFF) or controlled sweeps via run-sweep.sh:
sudo python3 benchmark.py
./run-sweep.sh desktop   # Foreground SSH to 'garuda', stores JSON in analytics/runs/
./run-sweep.sh mini-pc   # Foreground SSH to 'mini-pc', stores JSON in analytics/runs/
./run-sweep.sh laptop    # Local laptop sweep (requires battery >= 70% unless --allow-ac)

# Rebuild analytics/dashboard.html locally from analytics/runs/*.json
./analytics/dashboard.py
```

> [!NOTE]
> `benchmark.py` imports helpers from `diagnose.py`, so keep both files together when copying to another host. On APUs (`7840U`, `6900HX`), the `amdgpu` hwmon `PPT` sensor reports **whole-SoC** power (CPU + iGPU). Keep the AC adapter state constant and close background applications while running benchmarks.

---

## Running Tests

Zero external test dependencies are required (`unittest` and Node built-in test runner):

```bash
# Tuner & benchmark unit tests (fake sysfs: config validation, boost->freq order, GPU state, restore, lock, CPPC sweep)
python3 -B -m unittest discover -s tests -v

# Analytics generator & client JS tests
python3 -B -m unittest discover -s analytics/tests -v
node --test analytics/tests/test_app.js
```

---

## Execution Flow and Architecture

1. **Fail-Closed Typed Configuration (`load_config`)**:
   - Parses `KEY=VALUE` lines (stripping `#` comments, normalizing case) into immutable `TunerConfig`, `ProfileConfig`, and `FreqLimit` dataclasses.
   - Supports explicit frequency units (`2.8GHz`, `2800MHz`, `2800000kHz`), bare kHz integers `>= 100000` (rejecting `< 100000` to catch MHz typos), `ratio:<f>` in `(0.0, 1.0]`, `auto`, `nonlin`, `base`, `min`, and `none`.
   - Rejects unknown keys, malformed lines, invalid boost/mask/filter tokens, and contradictory GPU configs (`GPU_PERF_LEVEL=low/auto/high` combined with manual masks) with `ConfigError` at load time (exit `2` on startup; preserves previous valid config on `SIGHUP` reload).
   - **Zero-Config Defaults**: When `/etc/power-saver-tuner.conf` is absent, uses `power-saver` (`auto`, boost `keep`, GPU `low`), `balanced` (`auto`, boost `yes`, GPU `auto`), and `performance` (`none`, boost `no`, GPU `auto`).
2. **D-Bus Supervision & `SIGHUP` Reload**:
   - On startup, acquires `fcntl.flock` on `/run/power-saver-tuner/tuner.lock` and queries `ActiveProfile` via `busctl --json=short` (`timeout=10`), applying the active profile before entering the event loop.
   - Monitors `org.freedesktop.UPower.PowerProfiles` via `gdbus monitor` (`stderr=DEVNULL`) using `select.select` so `SIGTERM`, `SIGINT`, and `SIGHUP` are handled safely on the main loop without executing I/O inside signal handlers.
   - If `gdbus monitor` terminates unexpectedly, the daemon exits with status `1` so systemd (`Restart=always`, `RestartSec=5`) restarts it cleanly.
3. **Strict 3-Phase Hardware Application (`apply_profile_settings`)**:
   - **Phase 1 — CPU Boost**: Sets per-policy `cpufreq/boost` (`yes`/`no`, leaving `keep` untouched for PPD) while maintaining global `cpufreq/boost=1` so PPD does not hit `-EINVAL`.
   - **Phase 2 — CPU Max Frequency**: Resolves `auto` (`70%` of `acpi_cppc/nominal_freq` in `power-saver`, `100%` nominal in `balanced`, post-boost `cpuinfo_max_freq` in `performance`), `ratio:<f>` against `amd_pstate_max_freq` (independent of current boost state), or explicit/keyword caps, clamps within hardware bounds (predicting post-boost limits during `--dry-run`), lowers `scaling_min_freq` only if `target < scaling_min_freq`, and skips unchanged `sysfs` writes (`write_sysfs_idempotent`).
   - **Phase 3 — Declarative AMDGPU DPM**: Filters `card[0-9]*` DRM devices bound to `amdgpu` (`DRIVER=amdgpu` / `PCI_SLOT_NAME`), applies `manual` + `pp_dpm_sclk`/`pp_dpm_mclk` masks (reverting to `auto` if clock writes fail) or `low`/`auto`/`high`, and cleanly exits tuner-managed states (`managed_gpu_cards`) or stale `manual` states back to `auto` when switching to a profile with `GPU_PERF_LEVEL=none` (while preserving externally set `high`/`low` states, and leaving GPUs untouched everywhere if `manages_gpu()` is `False`).
4. **Coherent Shutdown Restore (`restore_all_defaults`)**:
   - On `SIGTERM`/`SIGINT` (only if the daemon has already applied settings), queries the current PPD profile, temporarily lifts boost while unlocking `scaling_max_freq` (`user_policy.max`) to the true turbo ceiling, restores managed boost (`0` if PPD is in `power-saver`, `1` otherwise), and restores managed GPU DPM (`auto`) without altering `scaling_governor`, EPP, or unmanaged GPUs.
