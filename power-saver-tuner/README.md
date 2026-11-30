# Power Saver Tuner

Unified, event-driven AMD CPU and GPU power management daemon for `power-profiles-daemon` (`power-saver`, `balanced`, `performance`). It pairs a single shared daemon script and systemd units with per-machine presets in `configs/`, while supporting automatic **Dynamic Hardware Autotuning (Zero-Config)** via ACPI CPPC and `sysfs` whenever `/etc/power-saver-tuner.conf` is omitted.

---

## 📋 Prerequisites

- **Packages:**
  - `python` (Python 3 standard library only — zero external PyPI dependencies)
  - `glib2` (provides `gdbus` for system D-Bus signal monitoring)
  - `systemd` (provides `busctl` and service/resume management)
  - `power-profiles-daemon`
- **Kernel & Firmware:**
  - `amd-pstate-epp` active (`amd_pstate=active` kernel parameter and ACPI CPPC enabled in BIOS/UEFI, especially important on AM4/Zen 2 boards).
  - `amdgpu.ppfeaturemask` kernel parameter is **only** required if you configure manual `GPU_SCLK_LIMIT_*` or `GPU_MCLK_LIMIT_*` state masks (not needed for `low`/`auto` `power_dpm_force_performance_level`).

---

## 📁 Files & Presets

### Shared Root Files
* `power-saver-tuner.py`: Unified daemon and CLI tool supporting per-machine config files and zero-config dynamic autotuning.
* `power-saver-tuner.service`: Shared systemd daemon unit installed in `/etc/systemd/system/` (`WantedBy=multi-user.target` so it runs on both graphical desktops and headless/SSH systems).
* `power-saver-tuner-resume.service`: Shared systemd `Type=oneshot` (`RemainAfterExit=no`) resume unit installed in `/etc/systemd/system/` that runs `--reapply --delay 1` after `suspend.target`, `hibernate.target`, `hybrid-sleep.target`, and `suspend-then-hibernate.target`.
* `deploy.sh`: One-command local/SSH deployment script (`laptop`, `desktop`, `mini-pc`, or `all`) with systemd unit migration (`reenable` + `restart`), SHA-256 verification, and `--dry-run` support.
* `diagnose.py`: Standalone hardware and power telemetry collector (static CPU/CPPC/AMDGPU snapshot, idle + load frequency/RAPL/temperature sampling, and optional `--test-profiles` sweep).

### Per-Machine Presets (`configs/`)
* `configs/desktop.conf` — **Garuda Linux Desktop** (AMD Ryzen 7 3700X, no iGPU + discrete AMD Radeon RX 9070): sets `LIMIT_FREQ_POWER_SAVER=1760000` and `LIMIT_FREQ_BALANCED=none` (with boost disabled, keeping CPU clock at the 3.60 GHz base), and forces the RX 9070 to `low` in Power Saver.
* `configs/laptop.conf` — **Framework Laptop 13** (Arch Linux, AMD Ryzen 7 7840U Phoenix APU + Radeon 780M iGPU): uses `LIMIT_FREQ_POWER_SAVER=auto` (1.10 GHz) and explicitly caps Balanced at `LIMIT_FREQ_BALANCED=2500000` (2.50 GHz) for cool, silent operation.
* `configs/mini-pc.conf` — **Minisforum UM690 Mini PC** (AMD Ryzen 9 6900HX Rembrandt APU + Radeon 680M iGPU): uses a laptop-inspired explicit curve with `LIMIT_FREQ_POWER_SAVER=1100000` (1.10 GHz efficiency floor), `LIMIT_FREQ_BALANCED=2800000` (2.80 GHz silent cap below the 3.30 GHz nominal base), and unrestricted Performance boost (`none`). Omitting `/etc/power-saver-tuner.conf` falls back to `auto`/`auto` zero-config autotuning for generic AMD APUs.

---

## 📊 Profile Behaviors and Configuration Details

Exact breakdown of how the 3 `power-profiles-daemon` profiles behave across all three machines:

### 🖥️ Desktop Configuration (Garuda — Ryzen 7 3700X + RX 9070)

| Parameter / Metric | 🔋 Power Saver | ⚖️ Balanced | 🚀 Performance |
| :--- | :--- | :--- | :--- |
| **CPU Scaling Driver** | `amd-pstate-epp` | `amd-pstate-epp` | `amd-pstate-epp` |
| **CPU Scaling Governor** | `powersave` (Enables EPP) | `powersave` (Enables EPP) | `performance` (Managed by PPD 0.30) |
| **CPU EPP Profile** | `power` (Max energy savings) | `balance_performance` | `performance` (Max power) |
| **CPU Max Frequency** | **1.76 GHz** (Measured load: `1.74 GHz`) | **3.60 GHz** (Base clock, boost off; measured load: `3.57 GHz`) | **4.43 GHz** (`cpuinfo_max_freq`; `4.40 GHz` rated) |
| **CPU Min Frequency** | **560 MHz** (`scaling_min_freq` in Power Saver) | **1.76 GHz** (`scaling_min_freq`; `560 MHz` hw min) | **1.76 GHz** (`scaling_min_freq`; `560 MHz` hw min) |
| **CPU Core Boost** | Disabled | Disabled | Enabled |
| **CPU Power (Est.)** | **~5W - 8W** (Light desktop tasks) | **~15W - 25W** (Efficiency sweet-spot) | **65W - 88W** (Stock TDP/PPT; higher with PBO) |
| **CPU Perf. (Est.)** | ~45% (Basic office/web) | ~85% (Snappy interface, quiet fans) | 100% (Maximum throughput) |
| **AMDGPU DPM Level** | **low** (Forced to minimum clocks) | **auto** (Driver dynamic scaling) | **auto** (Driver dynamic scaling) |
| **GPU Core Clock** | **~480 MHz** (DPM `low`, pstate `900 MHz` cap) | Dynamic up to **2.52 GHz** (`500 / 1503 / 2520 MHz`) | Dynamic up to **2.52 GHz** (`500 / 1503 / 2520 MHz`) |
| **GPU Memory Clock** | **456 MHz** (State 1 with high-refresh display; `96 MHz` State 0 when idle/low-refresh) | Dynamic up to **1.258 GHz** (`96–1258 MHz`) | Dynamic up to **1.258 GHz** (`96–1258 MHz`) |
| **GPU Power (Measured/Est.)** | **~39 W** (Measured `low` with display) | **~55–62 W** idle, up to **330 W** cap | **~55 W** idle, up to **330 W** cap |

---

### 💻 Laptop Configuration (Framework 13 — Ryzen 7 7840U + Radeon 780M)

| Parameter / Metric | 🔋 Power Saver | ⚖️ Balanced | 🚀 Performance |
| :--- | :--- | :--- | :--- |
| **CPU Scaling Driver** | `amd-pstate-epp` | `amd-pstate-epp` | `amd-pstate-epp` |
| **CPU Scaling Governor** | `powersave` (Enables EPP) | `powersave` (Enables EPP) | `performance` (Managed by PPD 0.30) |
| **CPU EPP Profile** | `power` (Max energy savings) | `balance_performance` | `performance` (Max power) |
| **CPU Max Frequency** | **1.10 GHz** (Non-linear threshold) | **2.50 GHz** (Custom config cap) | **5.13 GHz** (Unrestricted) |
| **CPU Min Frequency** | **419 MHz** (`scaling_min_freq` in Power Saver) | **1.10 GHz** (`scaling_min_freq`; `419 MHz` hw min) | **1.10 GHz** (`scaling_min_freq`; `419 MHz` hw min) |
| **CPU Core Boost** | Disabled | Disabled | Enabled |
| **CPU Power (Est.)** | **~3W - 5W** (Excellent battery life) | **~12W - 15W** (Fast and silent) | **28W - 35W+** (Maximum APU TDP) |
| **CPU Perf. (Est.)** | ~40% (Autonomy focused) | ~85% (Daily productivity) | 100% (Maximum throughput) |
| **AMDGPU DPM Level** | **low** (Forced to minimum clocks) | **auto** (Driver dynamic scaling) | **auto** (Driver dynamic scaling) |
| **GPU Core Clock** | Locked at **800 MHz** (State 0) | Dynamic up to **2.70 GHz** (State 2) | Dynamic up to **2.70 GHz** (State 2) |
| **GPU Memory Clock** | Locked at **1.00 GHz** (State 0) | Dynamic **1.00 / 1.60 / 2.80 GHz** | Dynamic **1.00 / 1.60 / 2.80 GHz** |
| **GPU Power (Est.)** | **~2W - 4W** (Minimum power draw) | **~1W - 15W** (Typical to full APU load) | **~1W - 15W** (Typical to full APU load) |

---

### 🔲 Mini PC Configuration (Minisforum UM690 — Ryzen 9 6900HX + Radeon 680M)

| Parameter / Metric | 🔋 Power Saver | ⚖️ Balanced | 🚀 Performance |
| :--- | :--- | :--- | :--- |
| **CPU Scaling Driver** | `amd-pstate-epp` | `amd-pstate-epp` | `amd-pstate-epp` |
| **CPU Scaling Governor** | `powersave` (Enables EPP) | `powersave` (Enables EPP) | `performance` (Managed by PPD 0.30) |
| **CPU EPP Profile** | `power` (Max energy savings) | `balance_performance` | `performance` (Max power) |
| **CPU Max Frequency** | **1.10 GHz** (Explicit efficiency floor) | **2.80 GHz** (Custom cap below 3.30 GHz base) | **4.94 GHz** (Unrestricted boost; 4.90 GHz rated) |
| **CPU Min Frequency** | **416 MHz** (`scaling_min_freq` in Power Saver) | **1.10 GHz** (`scaling_min_freq`; `416 MHz` hw min) | **1.10 GHz** (`scaling_min_freq`; `416 MHz` hw min) |
| **CPU Core Boost** | Disabled | Disabled | Enabled |
| **CPU Power (Measured RAPL / Est.)** | **4.98 W** idle / **9.82 W** full 16T load (measured) | **~7 W** idle / **~20–24 W** est. at `2.80 GHz` (`30.82 W` measured at `3.30 GHz`) | **14.36 W** idle / **65.00 W** RAPL all-core (`4.18 GHz` measured) |
| **CPU Perf. (Est.)** | ~40% (Basic desktop tasks) | ~85% (Snappy daily computing) | 100% (Maximum multi-core boost) |
| **AMDGPU DPM Level** | **low** (Minimum clocks) | **auto** (Driver dynamic scaling) | **auto** (Driver dynamic scaling) |
| **GPU Core Clock** | Locked at **200 MHz** (DPM `low`; states `200 / 700 / 2400 MHz`) | Dynamic up to **2.40 GHz** (`200 / 700 / 2400 MHz`) | Dynamic up to **2.40 GHz** (`200 / 700 / 2400 MHz`) |
| **GPU Memory Clock** | Locked at **1.00 GHz** (DPM `low`; states `1000 / 2400 MHz`) | Dynamic **1.00–2.40 GHz** | Dynamic **1.00–2.40 GHz** |
| **GPU Power (Measured/Est.)** | **~4.1 W** idle / **~9.6 W** load APU PPT (measured) | **~12–25 W** shared APU PPT | **~12 W** idle / **57.6 W** peak APU PPT (measured) |

> [!NOTE]
> **Governor & `scaling_min_freq` behavior under `power-profiles-daemon` 0.30 (`amd-pstate-epp`)**:
> Modern `power-profiles-daemon` (`0.30+`) handles switching `scaling_governor` between `performance` and `powersave` + EPP cleanly without `-EBUSY`. Accordingly, `ensure_epp_governors(profile)` only enforces `powersave` on `power-saver` and `balanced` while leaving `performance` governor handling to PPD. Additionally, `amd-pstate-epp` automatically lowers `scaling_min_freq` to hardware minimum on `power-saver` (`560`/`419`/`416 MHz`) and holds it at `lowest_nonlinear_freq` on `balanced`/`performance`; the daemon only lowers `scaling_min_freq` when a custom `target_freq` is below the current `scaling_min_freq` floor (preventing `-EINVAL`).

---

## 🛠️ Installation & Quick Restore Guide

Open a terminal and enter the `power-saver-tuner` directory inside your cloned repository:
```bash
cd /path/to/arch-install/power-saver-tuner
```

### Automated One-Command Deploy (Recommended)
```bash
./deploy.sh laptop          # Deploy locally to Framework 13
./deploy.sh desktop         # Deploy over SSH to 'garuda'
./deploy.sh mini-pc         # Deploy over SSH to 'mini-pc'
./deploy.sh all             # Deploy sequentially to all 3 machines
./deploy.sh --dry-run all   # Preview actions and checksums without modifying anything
```

### Manual Installation Steps

#### 1. Install the Shared Daemon and Systemd Units (All Machines)
```bash
sudo cp power-saver-tuner.py /usr/local/bin/power-saver-tuner.py
sudo chmod +x /usr/local/bin/power-saver-tuner.py

sudo cp power-saver-tuner.service /etc/systemd/system/power-saver-tuner.service
sudo cp power-saver-tuner-resume.service /etc/systemd/system/power-saver-tuner-resume.service
```

#### 2. Install the Machine-Specific Configuration
Choose **one** preset for your target machine (or omit `/etc/power-saver-tuner.conf` entirely to rely on built-in zero-config autotuning):

```bash
# Desktop (Garuda — Ryzen 7 3700X + RX 9070):
sudo cp configs/desktop.conf /etc/power-saver-tuner.conf

# Laptop (Framework 13 — Ryzen 7 7840U):
sudo cp configs/laptop.conf /etc/power-saver-tuner.conf

# Mini PC (Minisforum UM690 — Ryzen 9 6900HX):
sudo cp configs/mini-pc.conf /etc/power-saver-tuner.conf
```

#### 3. Enable Services
```bash
sudo systemctl enable --now power-profiles-daemon.service
sudo systemctl daemon-reload
sudo systemctl enable --now power-saver-tuner.service
sudo systemctl enable power-saver-tuner-resume.service
```

---

## ⚙️ Command-Line Interface (CLI)

```text
usage: power-saver-tuner.py [-h] [--config CONFIG] [--delay DELAY]
                            [--apply {power-saver,balanced,performance} |
                            --reapply | --daemon]

Power Saver Tuner for AMD systems

options:
  -h, --help            show this help message and exit
  --config CONFIG       Path to config file
  --delay DELAY         Optional delay in seconds before reapplying profile
                        (used with --reapply)
  --apply {power-saver,balanced,performance}
                        Apply profile settings once and exit
  --reapply             Query the active power profile and reapply its
                        settings once, then exit
  --daemon              Run in daemon mode monitoring DBus (default)
```

Examples:
```bash
# Test a preset without modifying /etc/power-saver-tuner.conf
sudo python3 power-saver-tuner.py --config configs/desktop.conf --apply power-saver

# Query the currently active profile and reapply /etc/power-saver-tuner.conf
sudo python3 power-saver-tuner.py --reapply --delay 1
```

---

## 🔍 Hardware Diagnostics

Use `diagnose.py` to inspect ACPI CPPC capabilities, AMDGPU states, and real RAPL/temperature telemetry on any AMD Linux machine:

```bash
# Read-only snapshot and load sample on the currently active profile
sudo python3 diagnose.py --out diag.log

# Full automated sweep across power-saver, balanced, and performance (restores original profile)
sudo python3 diagnose.py --test-profiles --out diag.log
```

---

## 🔄 Execution Flow and Architecture

1. **Initialization & Configuration Loading**:
   - Parses CLI arguments via `argparse`, enforcing mutually exclusive execution modes (`--apply`, `--reapply`, `--daemon`) and finite non-negative `--delay` values.
   - Reads `/etc/power-saver-tuner.conf` (or `--config`), stripping inline `#` comments, normalizing keys and values to lowercase, and logging warnings for unknown keys or malformed lines.
   - **Zero-Config Fallback**: When the config file does not exist, activates dynamic autotuning defaults (`power-saver`: `auto` + boost off + GPU `low`; `balanced`: `auto` + boost off + GPU `auto`; `performance`: `none` + boost on + GPU `auto`) and logs the fallback once per path.
   - On daemon startup, calls `reapply_current_profile()` (up to 3 attempts via `busctl`). If `ActiveProfile` cannot be retrieved, restores hardware defaults.

2. **D-Bus Monitoring & Hot-Reloading**:
   - Spawns `gdbus monitor --system --dest org.freedesktop.UPower.PowerProfiles --object-path /org/freedesktop/UPower/PowerProfiles`.
   - Matches `PropertiesChanged` events containing `'ActiveProfile': <'([^']+)'>`.
   - Re-reads the config file on every profile switch (enabling **hot-reloading** without restarting the service).

3. **Hardware Tuning Logic**:
   - **Governor Alignment**: On `amd-pstate-epp`, `ensure_epp_governors(profile)` ensures `scaling_governor=powersave` for `power-saver` and `balanced` while leaving `performance` governor handling to `power-profiles-daemon 0.30+`.
   - **CPU Boost**: Prefers per-policy `cpufreq/boost` toggles while keeping `/sys/devices/system/cpu/cpufreq/boost` at `1` (preventing `EINVAL` in `power-profiles-daemon`), falling back cleanly to the global boost file only when per-policy `boost` nodes do not exist.
   - **Frequency Resolution, Floor Guard & Clamping**:
     - `auto`: `amd_pstate_lowest_nonlinear_freq` (or 50% `cpuinfo_max_freq` fallback) on `power-saver`; nominal base frequency on `balanced`; `cpuinfo_max_freq` on `performance`.
     - `base`: Always resolves nominal base frequency (`acpi_cppc/nominal_freq` -> `base_frequency` -> 70% `cpuinfo_max_freq` fallback) regardless of active profile.
     - `ratio:<float>`: Fraction in `(0.0, 1.0]` of `cpuinfo_max_freq`.
     - `min` / `none` / `<kHz>`: Hardware minimum (`cpuinfo_min_freq`), hardware maximum (`cpuinfo_max_freq`), or explicit kHz integer.
     - All resolved targets are clamped within `[cpuinfo_min_freq, cpuinfo_max_freq]`. Whenever `target_freq < scaling_min_freq`, the script lowers `scaling_min_freq` first to prevent `-EINVAL`, otherwise letting `amd-pstate-epp` manage minimum floors natively across numerically sorted CPU policies.
   - **AMDGPU Tuning**: Discovers DRM devices bound specifically to the `amdgpu` driver (`uevent`/`driver`), applies exact `card*` matching for `GPU_DEVICE_FILTER`, validates `power_dpm_force_performance_level` and clock file availability before switching to `manual`, and automatically reverts DPM level if manual `pp_dpm_sclk`/`pp_dpm_mclk` writes fail.

4. **Post-Resume Reapplication**:
   - `power-saver-tuner-resume.service` runs `power-saver-tuner.py --reapply --delay 1` after suspend/hibernate targets complete, waiting 1s and retrying up to 5 times if `power-profiles-daemon` or `amdgpu` sysfs nodes are still settling.

5. **Resilience & Shutdown Cleanup**:
   - On D-Bus disconnect or monitor failure, terminates and reaps the `gdbus` subprocess, closes pipes, restores hardware defaults, sleeps 5 seconds, respawns the monitor, and reapplies the active profile once reconnected.
   - On `SIGTERM` or `SIGINT`, cleanly terminates/kills and waits on the `gdbus` child process, closes pipes, restores all hardware defaults, and exits with status `0`.

---

## 💡 Choice of Language (Python Rationale)

The daemon is written in Python rather than compiled languages like Go or Rust for the following reasons:
* **Event-Driven & CPU Efficient**: The daemon monitors D-Bus events (`gdbus monitor`) and stays idle in the background 99.99% of the time, consuming ~0.00% CPU.
* **Low Footprint**: Uses negligible RAM (~7 MB), making static binary memory optimizations practically irrelevant.
* **Zero External Dependencies**: Relies purely on the Python standard library alongside native system tools (`gdbus`, `busctl`), avoiding third-party D-Bus bindings.
* **Easy Maintenance**: Interpreted single-file script allows rapid inspection or parameter debugging directly on target machines without build toolchains.
