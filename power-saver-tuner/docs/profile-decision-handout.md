# Decision Handout: Power Profile Configuration (Historical Reference)

Working handout originally prepared for a separate decision session to select per-profile (`power-saver`, `balanced`, `performance`) settings across the three machines prior to applying [`docs/profile-decisions.ini`](./profile-decisions.ini) to `configs/*.conf`.

---

## 1. Context and Rules for the Decision Session

### State in the Repository at Handout Time
- [`power-saver-tuner.py`](../power-saver-tuner.py): refactored daemon (fail-closed config validation, declarative GPU model, explicit boost → frequency ordering, idempotent writes, removal of `ensure_epp_governors`, `flock` lock, `SIGHUP` reload, `--validate-config`, `--dry-run`).
- [`power-saver-tuner.service`](../power-saver-tuner.service) and legacy `power-saver-tuner-resume.service`: aligned systemd units at the time of evaluation.
- [`docs/code-review.md`](./code-review.md): technical architecture audit.
- [`docs/benchmark-results.md`](./benchmark-results.md): consolidated dataset analysis in [`analytics/runs/`](../analytics/runs/).
- **Pending decisions:** selecting final presets in [`configs/laptop.conf`](../configs/laptop.conf), [`configs/mini-pc.conf`](../configs/mini-pc.conf), [`configs/desktop.conf`](../configs/desktop.conf) and deciding whether to keep `power-saver-tuner-resume.service`.

### Session Scope
1. **Do not modify code or `.conf` files during analysis:** evaluate measured data against desired trade-offs (acoustics, thermals, battery life, responsiveness).
2. **Make no implicit assumptions:** explicitly decide every parameter per host (including whether to keep `power-saver-tuner-resume.service`).
3. **Deliverable:** the completed Section 5 decision block (saved later in [`docs/profile-decisions.ini`](./profile-decisions.ini)).

---

## 2. Technical Constraints and Supported Config Syntax (`power-saver-tuner.py`)

### Parameters Owned by `power-profiles-daemon` 0.30 (Do Not Duplicate)
- `scaling_governor`: `powersave` (`power-saver` and `balanced`), `performance` (`performance`).
- `energy_performance_preference` (EPP): `power` (`power-saver`), `balance_power` (battery) / `balance_performance` (AC) (`balanced`), `performance` (`performance`).
- `scaling_min_freq`: hardware min (`power-saver`), `amd_pstate_lowest_nonlinear_freq` (`balanced`/`performance`).
- Per-policy `boost`: `0` (`power-saver`), `1` (`balanced` and `performance`).

### Supported Keys and Fail-Closed Config Syntax
Each profile `<P>` ∈ `{POWER_SAVER, BALANCED, PERFORMANCE}` has five keys, plus a global filter:

- **`LIMIT_FREQ_<P>`**:
  - `auto`: targets `~70%` of nominal base frequency in `power-saver` (`~2.31 GHz` on 7840U/6900HX, `2.52 GHz` on 3700X), nominal `base` in `balanced`, `none` (post-boost max) in `performance`.
  - `nonlin`: `amd_pstate_lowest_nonlinear_freq` (`1.10 GHz` on 7840U/6900HX, `1.76 GHz` on 3700X).
  - `base`: ACPI CPPC nominal frequency (`3.30 GHz` on 7840U/6900HX, `3.60 GHz` on 3700X).
  - `min`: hardware minimum (`cpuinfo_min_freq`).
  - `none`: no cap beyond boost state (`cpuinfo_max_freq` = `base` when `boost=0`, turbo max when `boost=1`).
  - `ratio:<float>`: fraction in `(0.0, 1.0]` of `amd_pstate_max_freq` (hardware turbo ceiling).
  - Explicit frequencies: integer `<kHz>` `>= 100000` (e.g., `2800000`), or unit-suffixed `<N>MHz` / `<N>GHz` (e.g., `2800MHz`, `2.8GHz`). Bare integers `< 100000` are rejected (`ConfigError`).
- **`DISABLE_BOOST_<P>`**:
  - `yes` / `true` / `1`: force boost disabled (`0`).
  - `no` / `false` / `0`: force boost enabled (`1`).
  - `keep` / `auto` / `ppd`: leave `boost` untouched (delegated to PPD: `0` in `power-saver`, `1` in `balanced`/`performance`).
- **`GPU_PERF_LEVEL_<P>`**: `auto`, `low`, `high`, `manual`, `none` (if an earlier profile used `manual`, switching to `none` without masks restores `auto`).
- **`GPU_SCLK_LIMIT_<P>`** and **`GPU_MCLK_LIMIT_<P>`**: `none` or space-separated indices (e.g., `0 1`). **Note:** combining masks with `GPU_PERF_LEVEL=auto|low|high` fails validation (`ConfigError`); use `manual` or `none`.
- **`GPU_DEVICE_FILTER`**: `all`, `cardN`, or PCI slot (`0000:03:00.0`).

---

## 3. Per-Machine Data Sheets and Trade-Offs

*(Full dataset details are in [`docs/benchmark-results.md`](./benchmark-results.md) and [`analytics/dashboard.py`](../analytics/dashboard.py).)*

---

### A. Framework Laptop 13 — Ryzen 7 7840U + Radeon 780M (`configs/laptop.conf`)

**Pre-calibration baseline in `configs/laptop.conf`:**
- `LIMIT_FREQ`: `power-saver=auto`, `balanced=2500000`, `performance=none`
- `DISABLE_BOOST`: `power-saver=yes`, `balanced=yes`, `performance=no`
- `GPU_PERF_LEVEL`: `power-saver=low`, `balanced=auto`, `performance=auto`
- *Note:* under the updated daemon, `LIMIT_FREQ_POWER_SAVER=auto` resolves to `~2.31 GHz` (70% of `3301 MHz`), not `1.10 GHz` (`nonlin`).

**Battery sweep data (`epp=balance_power`, ~35% brightness, 2 rep across 6 points + 3 rep across 4 finalists):**
- *Battery EC lag:* `bat_j` is reliable over 30 s windows (`idle`/`burst`, median extra-SoC overhead `bat - PPT = 1.66 W`). On short `st`/`mt` bursts, use RAPL (+ `EstSys_J = rapl_J + 1.66 * dur_s`).

| Point (Battery, `balanced`) | `idle` RAPL / Bat | `burst` RAPL / `p95` (6-pt) | `st` RAPL (`EstSys`) / dur / `Tmax` | `mt` RAPL (`EstSys`) / dur / `Tmax` |
| :--- | :--- | :--- | :--- | :--- |
| `nonlin` (1.10 GHz) | 1.24 / 6.65 W | 98.9 J / 46.4 ms | 63.4 J (82.1) / 11.25 s / 37.9 °C | 154.0 J (180.8) / 16.12 s / 40.4 °C |
| `1700MHz` | 1.20 / 6.90 W | 79.9 J / 30.5 ms | 46.1 J (58.6) / 7.54 s / 36.9 °C | 120.7 J (138.1) / 10.46 s / 41.2 °C |
| `2200MHz` (3-rep / 2-rep) | 1.05–1.20 W / 6.7–6.9 W | 53.6–79.9 J / 10.8–23.3 ms | 16.0 J / 2.60 s / 37.0 °C *(6-pt: 35.4 J / 5.82 s)* | **50.3 J** / 3.62 s / **42.4 °C** *(6-pt: 113.4 J / 127.0)* |
| `2500MHz` (3-rep) | 1.01 W / 6.11 W | 56.4 J / 10.1 ms | 15.1 J / 2.41 s / 36.9 °C | 51.2 J / 3.37 s / 43.8 °C |
| `2800MHz` (3-rep / 2-rep) | 1.06–1.23 W / 6.9–7.2 W | 55.4–74.1 J / 10.3–23.3 ms | 15.1 J / 2.40 s / 37.1 °C *(6-pt: 31.4 J / 4.90 s)* | 51.1 J / 3.27 s / **44.9 °C** *(6-pt: 116.7 J / 127.9)* |
| `base` (3.30 GHz, 3-rep / 2-rep) | 1.05–1.24 W / 6.4–7.3 W | 55.0–76.7 J / 10.4–23.1 ms | 15.0 J / 2.41 s / 37.0 °C *(6-pt: 30.9 J / 4.60 s)* | 52.4 J / 3.09 s / 46.9 °C *(6-pt: 123.6 J / 133.7)* |
| `boost` (5.13 GHz, 2-rep) | 1.20 / 6.61 W | 79.5 J / 22.1 ms | 31.5 J (37.8) / 3.78 s / 44.1 °C | 154.8 J (163.6) / 5.32 s / **73.2 °C** |

*(Note: the 2-rep and 3-rep sweeps calibrated independent work sizes; compare values within each series.)*

**AC sweep data (`epp=balance_performance`, 3 rep, 0 warnings):**

| Point (AC, `balanced`) | `idle` RAPL | `burst` RAPL / `p95` | `st` RAPL / dur / `Tmax` | `mt` RAPL / dur / `Tmax` |
| :--- | :--- | :--- | :--- | :--- |
| `2200MHz` | 5.87 W | 192.0 J / 11.6 ms | 24.1 J / 2.55 s / 46.9 °C | 63.3 J / 3.58 s / 53.0 °C |
| `2500MHz` | 5.89 W | 195.9 J / 9.6 ms | 22.5 J / 2.26 s / 47.2 °C | 62.6 J / 3.20 s / 55.2 °C |
| `2800MHz` | 6.07 W | 194.6 J / 8.5 ms | 20.2 J / 2.00 s / 47.0 °C | **62.6 J / 2.86 s / 57.1 °C** |
| `base` (3.30 GHz) | 6.07 W | 197.7 J / 7.7 ms | **19.0 J / 1.70 s** / 47.5 °C | 65.9 J / 2.43 s / 62.1 °C |
| `boost` (5.13 GHz) | 6.14 W | 195.0 J / 7.5 ms | 24.3 J / 1.13 s / **65.9 °C** | 94.2 J / 1.86 s / **83.9 °C** |

**Radeon 780M GPU isolation (battery, `power-saver`, `base`):** `gpu:auto` vs `gpu:low` → `idle` `1.19` vs `1.19 W` RAPL (`4.75` vs `4.69 W` PPT); `burst` `123.4` vs `122.1 J` RAPL (`202.3` vs `208.2 J` Bat). No gain from `low`.

**Neutral decision options (Laptop):**
- **`power-saver` CPU:**
  - `2200MHz` (or `auto` = `~2.31 GHz`): lowest temperature and silent fan even under `mt` (`42.4 °C` battery / `53.0 °C` AC), lowest `mt` energy, no `burst` slowdown, slower `st` on AC (`2.55` vs `1.70 s` at `base`).
  - `2500MHz` / `2800MHz`: middle ground.
  - `none` (`3.30 GHz`, boost off via PPD): fastest `st` on AC (`19.0 J`), `mt` reaches `62.1 °C` on AC (`46.9 °C` battery).
  - *(Avoid `nonlin` / `1.10 GHz`: +44% to +150% energy, +190% duration).*
- **`power-saver` Boost:** `keep` (let PPD set `0`) or `yes` (force `0`).
- **`power-saver` GPU:** `auto`/`none` (identical draw, zero compositor/video risk) or `low` (forces minimum clocks without measured gain).
- **`balanced` CPU + Boost:**
  - `2800MHz` + boost `yes` (off): outperforms `2500MHz` on AC in both speed and `st` energy at equal `mt` energy (`62.6 J`, `57.1 °C`), while matching `base` on battery `st` with cooler `mt`.
  - `none` (`3.30 GHz`) + boost `yes` (off): prioritizes `st` responsiveness on AC (`1.70 s`), accepting `62.1 °C` on `mt`.
  - `none` + boost `keep`/`no` (on): maximum single-thread speed (`1.13 s`), but `mt` on AC hits `83.9 °C` (`94.2 J`).
- **`balanced` GPU:** `auto` (or `none` to leave untouched).
- **`performance`:** `none` (or calibrated cap) + `boost=no` (on) + `GPU=auto`/`none`.

---

### B. Minisforum UM690 Mini PC — Ryzen 9 6900HX + Radeon 680M (`configs/mini-pc.conf`)

**Pre-calibration baseline in `configs/mini-pc.conf`:**
- `LIMIT_FREQ`: `power-saver=1100000`, `balanced=2800000`, `performance=none`
- `DISABLE_BOOST`: `power-saver=yes`, `balanced=yes`, `performance=no`
- `GPU_PERF_LEVEL`: `power-saver=low`, `balanced=auto`, `performance=auto`

**Measured CPU sweep data (`balanced`, AC — full 2-rep `11:19` & finalist 3-rep `16:53`):**

| Point | Series | `idle` RAPL | `burst` RAPL / `p95` | `st` RAPL / dur / `Tmax` | `mt` RAPL / dur / `Tmax` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `nonlin` (1.12 GHz) | 2-rep | 3.15 W | 174.9 J / 82.9 ms | 108.5 J / 22.46 s / 31.2 °C | 241.4 J / 28.91 s / 33.2 °C |
| `1700MHz` | 2-rep | 3.14 W | 168.4 J / 54.6 ms | 73.5 J / 14.79 s / 31.1 °C | 205.7 J / 18.80 s / 34.0 °C |
| `2200MHz` | 2-rep / 3-rep | 3.14 / 3.84 W | 146.5 / 160.9 J (43.3 ms) | 50.4 / 59.9 J (11.6 s) / 30 °C | **185.8 / 190.4 J** (14.8 s) / **34 °C** |
| `2800MHz` | 2-rep / 3-rep | 3.13 / 3.90 W | 143.3 / 162.7 J (34.1 ms) | 47.9 / 52.0 J (8.8 s) / 30–31 °C | 211.4 / 215.5 J (11.5 s) / 36.5–37.8 °C |
| `base` (3.30 GHz) | 2-rep / 3-rep | 3.14 / 3.88 W | 143.2 / 156.8 J (30.1 ms) | **44.0 / 48.4 J** (7.6 s) / 30–31 °C | 240.8 / 240.8 J (9.8–9.9 s) / 39.5–41.2 °C |
| `boost` (4.94 GHz) | 2-rep | 3.13 W | 142.2 J / 30.5 ms | 79.2 J / 5.46 s / 47.4 °C | 460.2 J / 7.82 s / **61.8 °C** |

**Radeon 680M GPU isolation (`power-saver`, `base`, 2+2 rep):**
- `gpu:auto`: `idle` `3.16–3.23 W`, `burst` `162.6–163.3 J` (`p95 66.4–67.0 ms`).
- `gpu:low`: `idle` `3.10–3.11 W`, `burst` **`110.8–110.9 J`** (`p95 67.1 ms`) → **`-32%` burst energy across 4/4 rep**.

**Neutral decision options (Mini PC):**
- **`power-saver` GPU:** **`low`** is a clear win (`-32%` on bursts).
- **`power-saver` CPU + Boost:**
  - `2200MHz` (or `auto` = `~2.31 GHz`): `mt` minimum (`190.4 J`, `34.0 °C`), `st` `59.9 J`.
  - `2800MHz`: faster `st` compromise (`52.0 J`), `+25 J` on `mt`.
  - *(Avoid `1100000`/`nonlin`: wastes energy on `st`/`burst` and is much slower).*
- **`balanced` CPU + Boost:**
  - `2800MHz` + boost `yes` (off): `-10.5%` `mt` energy vs `base`, `36.5 °C`, good `st` speed.
  - `none` (`3.30 GHz`) + boost `yes` (off): best `st` (`48.4 J`, `7.56 s`), `mt` `240.8 J` / `39.5 °C`.
  - `2200MHz` + boost `yes` (off): lowest absolute `mt` energy, ideal for parallel/server loads.
  - `none` + boost `keep`/`no` (on): `st` `5.46 s`, at `+80%` `st` and `+91%` `mt` energy (`61.8 °C`, loud fan).
- **`performance`:** `none` (or calibrated cap) + `boost=no` (on) + `GPU=auto`.

---

### C. Garuda Desktop — Ryzen 7 3700X + Radeon RX 9070 (`configs/desktop.conf`)

**Pre-calibration baseline in `configs/desktop.conf`:**
- `LIMIT_FREQ`: `power-saver=1760000`, `balanced=none`, `performance=none`
- `DISABLE_BOOST`: `power-saver=yes`, `balanced=yes`, `performance=no`
- `GPU_PERF_LEVEL`: `power-saver=low`, `balanced=auto`, `performance=auto`

**Measured CPU sweep data (`balanced`, active monitor steady, 2 rep, 0 warnings):**

| Point | `idle` RAPL | `burst` RAPL / `p95` | `st` RAPL / dur / `Tmax` | `mt` RAPL / dur / `Tmax` |
| :--- | :--- | :--- | :--- | :--- |
| `nonlin` (1.76 GHz) | 22.86 W | 704.3 J / 39.4 ms | 247.8 J / 10.25 s / 42.4 °C | 543.1 J / 15.30 s / 46.1 °C |
| `2200MHz` | 22.85 W | 714.4 J / 31.0 ms | 203.2 J / 8.11 s / 43.4 °C | 468.1 J / 11.92 s / 48.0 °C |
| `2800MHz` | 22.46 W | 691.7 J / 24.6 ms | 159.7 J / 6.38 s / 44.0 °C | 398.6 J / 9.21 s / 50.2 °C |
| `3200MHz` | 22.51 W | 685.8 J / 21.5 ms | 157.3 J / 6.24 s / 44.6 °C | **372.3 J** / 7.99 s / 51.8 °C |
| `base` (3.60 GHz) | **22.53 W** | 703.4 J / **18.9 ms** | **129.2 J / 4.94 s** / 46.1 °C | 387.2 J / **7.12 s** / 55.5 °C |
| `boost` (4.43 GHz) | 24.68 W | 747.8 J / 17.3 ms | 143.1 J / 4.27 s / 57.1 °C | 549.5 J / 6.39 s / **71.6 °C** |

**RX 9070 GPU isolation (`power-saver`, `base`, 3+3 rep, 0 warnings):**
- `gpu:auto`: `idle` `40.65–40.94 W`, `burst` `41.00–43.26 W` (`p95 22.8–23.2 ms`).
- `gpu:low`: `idle` **`33.00–33.03 W`**, `burst` **`33.00 W`** (`p95 22.9–23.7 ms`) → **`-7.7` to `-10.3 W` fixed savings** with zero latency penalty.

**Neutral decision options (Desktop):**
- **`power-saver` GPU:** **`low`** (net savings confirmed across 6/6 rep).
- **`power-saver` CPU + Boost:**
  - `none` (`3.60 GHz`, boost off via PPD): best `st` (`129.2 J`), `idle` `22.5 W`, burst latency `18.9 ms`. *(The legacy `1760000` cap worsened `st` by +92% and `mt` by +40% with zero idle gain.)*
  - `3200MHz` (or `2800MHz`): saves `~15 J` (`-3.9%`) on `mt` at the cost of `+28 J` (`+22%`) on `st`.
- **`balanced` CPU + Boost:**
  - `none` (`3.60 GHz`) + boost `yes` (off): strong overall vs boost (`-2.1 W` idle, `-10%` `st`, `-30%` `mt`, `55.5` vs `71.6 °C`).
  - `3200MHz` + boost `yes` (off): minor `mt` reduction (`-3.9%`), worsens `st` (`+22%`).
  - `none` + boost `keep`/`no` (on): maximum `st` responsiveness (`4.27 s`), but `idle` `+2.1 W` and `mt` `549.5 J` (`71.6 °C`).
- **`balanced` / `performance` GPU:** `auto` (or `none` if externally managed by LACT/CoreCtrl, noting that `restore_all_defaults()` leaves GPUs untouched only when no profile manages GPU).
- **`performance`:** `none` (or calibrated cap) + `boost=no` (on) + `GPU=auto`.

---

## 4. Follow-Up Item: `power-saver-tuner-resume.service`

- On **Laptop**, masking `power-saver-tuner-resume.service` (`mask --runtime`) showed PPD did not emit a D-Bus change pre-suspend on a no-op switch, whereas KDE PowerDevil/PPD re-emitted an active profile signal on wake.
- On headless hosts (**Mini PC**) or setups without desktop D-Bus signals on wake, `rtcwake -m mem` testing via [`test-resume-remote.sh`](../test-resume-remote.sh) was used to verify whether `amd-pstate-epp` and `amdgpu` natively retain limits across S3 suspend.
- **Options for `resume.service`:**
  1. **Keep enabled** on hosts using suspend/hibernate.
  2. **Remove** if S3 verification confirms zero drift on every host.

---

## 5. Return Decision Template

Fill out this block (replacing `<...>`) during the evaluation session:

```ini
# === FINAL POWER-SAVER-TUNER DECISIONS ===

[laptop] # configs/laptop.conf
LIMIT_FREQ_POWER_SAVER=<2200000 | 2500000 | 2800000 | auto | none | ...>
LIMIT_FREQ_BALANCED=<2800000 | 2500000 | none | ...>
LIMIT_FREQ_PERFORMANCE=<none | ...>
DISABLE_BOOST_POWER_SAVER=<keep | yes | no>
DISABLE_BOOST_BALANCED=<yes | no | keep>
DISABLE_BOOST_PERFORMANCE=<no | yes | keep>
GPU_PERF_LEVEL_POWER_SAVER=<auto | low | none>
GPU_PERF_LEVEL_BALANCED=<auto | none>
GPU_PERF_LEVEL_PERFORMANCE=<auto | none>
# optional: rationale / priority

[mini-pc] # configs/mini-pc.conf
LIMIT_FREQ_POWER_SAVER=<2200000 | 2800000 | auto | none | ...>
LIMIT_FREQ_BALANCED=<2800000 | none | 2200000 | ...>
LIMIT_FREQ_PERFORMANCE=<none | ...>
DISABLE_BOOST_POWER_SAVER=<keep | yes | no>
DISABLE_BOOST_BALANCED=<yes | no | keep>
DISABLE_BOOST_PERFORMANCE=<no | yes | keep>
GPU_PERF_LEVEL_POWER_SAVER=<low | auto>
GPU_PERF_LEVEL_BALANCED=<auto | none>
GPU_PERF_LEVEL_PERFORMANCE=<auto | none>
# optional: rationale / priority

[desktop] # configs/desktop.conf
LIMIT_FREQ_POWER_SAVER=<none | 3200000 | 2800000 | ...>
LIMIT_FREQ_BALANCED=<none | 3200000 | ...>
LIMIT_FREQ_PERFORMANCE=<none | ...>
DISABLE_BOOST_POWER_SAVER=<keep | yes | no>
DISABLE_BOOST_BALANCED=<yes | no | keep>
DISABLE_BOOST_PERFORMANCE=<no | yes | keep>
GPU_PERF_LEVEL_POWER_SAVER=<low | auto | none>
GPU_PERF_LEVEL_BALANCED=<auto | none>
GPU_PERF_LEVEL_PERFORMANCE=<auto | none>
# optional: rationale / priority

[resume-service]
# KEEP_ALL | KEEP_LAPTOP_ONLY | REMOVE
ACTION=<...>
```

---

## 6. Quick Repository References

- [`docs/benchmark-results.md`](./benchmark-results.md) — Consolidated tables across all sweeps and Framework 13 EC lag notes.
- [`docs/code-review.md`](./code-review.md) — Codebase state, audit items C1–C9, and test/deploy improvements.
- [`analytics/README.md`](../analytics/README.md) — Interactive dashboard generator (Pareto, GPU & Idle, Battery Lab `P_ext`, Compare & Diagnostics).
- [`configs/`](../configs/) — Machine presets updated with the final choices.
