# Technical Analysis and Status of `power-saver-tuner`

**Scope:** [`power-saver-tuner.py`](../power-saver-tuner.py), [`diagnose.py`](../diagnose.py), [`deploy.sh`](../deploy.sh), systemd unit ([`power-saver-tuner.service`](../power-saver-tuner.service)), presets in [`configs/`](../configs/), and documentation.

**Verified target platform behavior (kernel 7.3.6, `amd-pstate-epp`, `power-profiles-daemon` 0.30):**
- `power-profiles-daemon` 0.30 directly manages `scaling_governor`, `energy_performance_preference`, `scaling_min_freq` (`amd_pstate_lowest_nonlinear_freq` in `balanced`/`performance`, `cpuinfo_min_freq` in `power-saver`), and per-policy `boost` (`0` in `power-saver`, `1` in `balanced`/`performance`). It does not manage `scaling_max_freq` or `amdgpu` `power_dpm_force_performance_level`.
- When a policy's `boost` is `0`, `cpuinfo_max_freq` drops to the base nominal frequency (e.g., `3301000` kHz on the Ryzen 7 7840U instead of `5134889` kHz); `amd_pstate_max_freq`, however, preserves the true hardware turbo ceiling.

---

## 1. Summary of Findings

| ID | Area | Status | Outcome |
| :--- | :--- | :--- | :--- |
| **C1** | Fail-open config parsing and ambiguous units | **Resolved** | Typed model (`dataclasses`/`Enum`), fail-closed validation in `load_config()`, unit support (`GHz`/`MHz`/`kHz`), rejection of ambiguous bare integers `< 100000` |
| **C2** | Incoherent `restore_all_defaults()` and harmful disconnect restore | **Resolved** | Leaves `scaling_governor`/EPP untouched, restores GPU only when managed by config, skips resetting on D-Bus drop, unlocks `user_policy.max` cleanly before keeping `boost=0` on `power-saver` |
| **C3** | Persistent GPU `manual` state across profiles | **Resolved** | Declarative per-profile model: exits `manual` (or tuner-managed states) back to `auto` when switching to `none` while preserving external `high`/`low`; rejects contradictory configs at load time |
| **C4** | Ownership conflict with PPD 0.30 (`ensure_epp_governors`) | **Resolved** | Removed `ensure_epp_governors()`; added `auto`/`keep` policy to delegate boost decisions to PPD where desired |
| **C5** | Implicit `cpuinfo_max_freq` dependency on boost state | **Resolved** | Explicit boost → frequency order; `ratio:` computed against `amd_pstate_max_freq`; `auto` in `power-saver` detached from `lowest_nonlinear_freq`; `--dry-run` predicts post-boost limits |
| **C6** | Redundant D-Bus reconnect loop and fragile parsing | **Resolved** | Removed reconnect loop in favor of systemd `Restart=always`; structured `busctl --json=short` queries with timeout and type guard |
| **C7** | Race conditions, unsafe signal handlers, missing live reload | **Resolved** | Shared `flock` in `/run/power-saver-tuner/` (runtime-resolved with `XDG_RUNTIME_DIR`/`/tmp` permission fallback), synchronous shutdown via `select`, `SIGHUP` config reload (`ExecReload=`) |
| **C8** | Measurement methodology in `diagnose.py` | **Resolved** | Added [`benchmark.py`](../benchmark.py), [`run-sweep.sh`](../run-sweep.sh), and [`analytics/dashboard.py`](../analytics/dashboard.py); consolidated results in [`benchmark-results.md`](./benchmark-results.md) |
| **C9** | `deploy.sh`: missing hardware guard and pre-verification overwrite | **Resolved** | CPU guard (`/7840U/`, `/3700X/`, `/6900HX/`, `--force-host` override), SSH timeouts, staging SHA-256 + `--validate-config` before `sudo install`, destination SHA-256 before restart, real post-restart health check (`SubState=running`, `NRestarts=0`), isolated child `all` targets, legacy `resume.service` cleanup |
| **—** | `configs/*.conf` calibration and `resume.service` decision | **Resolved** | Calibrated presets for all 3 hosts + [`configs/example.conf`](../configs/example.conf); removed `power-saver-tuner-resume.service` after S3 tests; unit migrated to `WantedBy=power-profiles-daemon.service` with `PrivateTmp=yes` |

---

## 2. Details of Daemon Fixes (`power-saver-tuner.py`)

### C1. Fail-Open Config and Silent Failure Risks
In the original version, malformed values in `/etc/power-saver-tuner.conf` (out-of-range `ratio:`, invalid integers, typos in `DISABLE_BOOST_*` like `yse`) silently fell back to "no limit" or "boost enabled", while a MHz typo (`2800`) was silently clamped to `cpuinfo_min_freq` (`~419 MHz`).
- **Implemented fix:** `load_config()` validates the entire file at load time using immutable dataclasses (`TunerConfig`, `ProfileConfig`, `FreqLimit`) and raises `ConfigError` on malformed lines, unknown keys, unrecognized tokens, invalid GPU masks, contradictory GPU settings (`GPU_PERF_LEVEL=low` + `GPU_SCLK_LIMIT=...`), or bare integers `< 100000` (preventing MHz/kHz mistakes). Explicit units (`2.8GHz`, `2800MHz`, `2800000kHz`) and the `nonlin` keyword are supported.

### C2. Incoherent Shutdown Restore
The original `restore_all_defaults()` called `ensure_epp_governors()` with `profile=None` (forcing `powersave` even when PPD was in `performance`), forced GPU DPM to `auto` even when all profiles specified `GPU_PERF_LEVEL=none`, and ran during transient D-Bus disconnects causing power spikes. Moreover, writing `scaling_max_freq` while `boost=0` left kernel `user_policy.max` pinned to the nominal clock on subsequent switches to `balanced`/`performance`.
- **Implemented fix:** `restore_all_defaults()` checks the active PPD profile (`active_profile`): if boost is managed or PPD is in `power-saver`, it momentarily enables boost (`1`), writes the true turbo ceiling (`amd_pstate_max_freq` / `cpuinfo_max_freq`) to `scaling_max_freq` so `user_policy.max` is unlocked, and then re-disables boost (`0`) when `active_profile == "power-saver"`. It touches `power_dpm_force_performance_level` **only** when `TunerConfig.manages_gpu()` is True, and never touches `scaling_governor` or EPP.

### C3. Persistent GPU `manual` State and Contradictions
If a profile configured `GPU_SCLK_LIMIT_*` / `GPU_MCLK_LIMIT_*` (putting `power_dpm_force_performance_level` into `manual`) and the next profile specified `GPU_PERF_LEVEL=none` without masks, the GPU remained stuck in `manual` with the previous masks.
- **Implemented fix:** Declarative per-profile GPU state. The daemon tracks cards whose DPM state it modified (`managed_gpu_cards`) and cleanly exits tuner-managed states or stale `manual` states back to `auto` when switching to a profile with `GPU_PERF_LEVEL=none` (preserving externally configured `high`/`low` states).

### C4. Overlap with `power-profiles-daemon` 0.30
`ensure_epp_governors()` wrote `scaling_governor=powersave` in competition with PPD 0.30, risking resets of cached EPP preferences. PPD 0.30 also natively controls per-policy boost (`0` in `power-saver`, `1` in `balanced`/`performance`), making `DISABLE_BOOST_POWER_SAVER=yes` redundant while `DISABLE_BOOST_BALANCED=yes` explicitly overrides PPD.
- **Implemented fix:** Removed `ensure_epp_governors()`. Global boost (`/sys/devices/system/cpu/cpufreq/boost`) is kept at `1` whenever per-policy `boost` nodes exist and a profile applies an override (`yes`/`no`), preventing `-EINVAL` on PPD transitions; added `keep`/`auto`/`ppd` for `DISABLE_BOOST_*` when delegating boost control to PPD.

### C5. Boost/Frequency Ordering and `auto` / `ratio:` Semantics
With `boost=0`, `cpuinfo_max_freq` drops to the nominal frequency, making `ratio:`, fallbacks, and `none` order-dependent. Empirical benchmarks in [`benchmark-results.md`](./benchmark-results.md) also showed that the old `auto` default in `power-saver` (`amd_pstate_lowest_nonlinear_freq`, `~1.10 GHz` on APUs, `1.76 GHz` on 3700X) increased active workload energy by `+35%` to `+150%` without lowering idle power.
- **Implemented fix:**
  - Enforced strict execution order: **1) boost**, **2) read bounds + `scaling_max_freq`**, **3) GPU**.
  - Computed `ratio:` against `amd_pstate_max_freq` (true turbo ceiling) with fallback to `cpuinfo_max_freq`, clamped to post-boost hardware bounds (with post-boost prediction during `--dry-run`).
  - Changed `auto` in `power-saver` to `~70%` of `acpi_cppc/nominal_freq` (retaining `nonlin` as an explicit keyword if needed); `auto` in `balanced` targets `nominal_freq`.
  - Removed dead `get_nominal_freq()` and Intel-only `base_frequency` fallback.

### C6 and C7. D-Bus Supervision, Signals, Concurrency, and Idempotent Writes
- **D-Bus and supervision:** Removed the respawn + restore loop in `run_daemon()`. `gdbus monitor` natively follows PPD restarts; if `gdbus` exits unexpectedly, the daemon exits with status `1` so systemd (`Restart=always`) restarts it cleanly. `get_current_profile()` uses `busctl --json=short` with `timeout=10`, `isinstance(payload, dict)` guard, and regex fallback, while `gdbus` `stderr` is directed to `DEVNULL`. Unsupported profile names are rejected cleanly in both `reapply_current_profile()` and `run_daemon()`.
- **Concurrency and signals:** Shared `fcntl.flock` lock (`RUN_LOCK_PATH = /run/power-saver-tuner/tuner.lock` resolved at call time, falling back cleanly to `XDG_RUNTIME_DIR`/`/tmp` if directories or permissions block access) across daemon and manual `--apply`/`--reapply`, paired with `RuntimeDirectoryPreserve=yes` in [`power-saver-tuner.service`](../power-saver-tuner.service). Signal handlers (`SIGTERM`, `SIGINT`, `SIGHUP`) are registered before startup reapply and avoid non-signal-safe `Popen` methods (`os.kill` on `proc_pid` only; `select.select` loop handles shutdown and `SIGHUP` reload on the main thread). Early `SIGTERM` before any applied profile skips `restore_all_defaults()`.
- **Discovery and idempotency:** Prefers `/sys/devices/system/cpu/cpufreq/policy[0-9]*` (fallback `cpu*/cpufreq`), extends GPU filtering to persistent `PCI_SLOT_NAME`, skips unchanged `sysfs` writes (`check_current=False` for formatted `pp_dpm_sclk`/`mclk` tables), and enforces `euid == 0` unless `--validate-config` or `--dry-run` is passed.

---

## 3. Deployment Hardening, Automated Tests, and Documentation

### C9. Hardening and Cleanup of `deploy.sh` (`Resolved`)
- Enforces target CPU identity (`/7840U/`, `/3700X/`, `/6900HX/` in `/proc/cpuinfo`, explicitly bypassable with `--force-host`) before any `sudo install`, and sets explicit SSH/SCP timeouts (`ConnectTimeout=10`, `ServerAliveInterval=15`).
- Verifies staging SHA-256 digests and `--validate-config` **before** overwriting `/usr/local/bin` or `/etc`, then re-verifies destination SHA-256 digests **before** restarting systemd, followed by a `2 s` post-restart health check (`ActiveState=active`, `SubState=running`, `MainPID > 0`, `NRestarts=0`).
- Automatically removes any legacy `/etc/systemd/system/power-saver-tuner-resume.service` (`disable --now` + `rm -f`), warns on conflicting power services (`tlp`, `tuned`, `auto-cpufreq`), resets stale `low` AMDGPU DPM states to `auto` when the installed config does not manage the GPU (`not manages_gpu()`), uses a single `EXIT` cleanup trap, and runs `all` targets as isolated child processes (`bash "$0" <target>`) to preserve `set -euo pipefail` and always emit a final summary.
- Fixed the boot ordering cycle in [`power-saver-tuner.service`](../power-saver-tuner.service) by migrating from `WantedBy=multi-user.target` to `WantedBy=power-profiles-daemon.service` (verified with `systemd-analyze verify --recursive-errors=no`).

### Automated Tests and Documentation (`Resolved`)
- Added the stdlib `unittest` suite [`tests/test_tuner.py`](../tests/test_tuner.py) backed by an isolated fake `sysfs` tree: covers all repo presets, fail-closed config/unit/mask/filter validation, boost→frequency order and `ratio:` against `amd_pstate_max_freq`, `--dry-run` boost prediction, idempotent writes, declarative GPU transitions (preserving external `high` on `none`), PPD-coherent `restore_all_defaults()` (`boost=1` → turbo `scaling_max_freq` unlock → `boost=0` on `power-saver`), `get_current_profile()`, `run_daemon()` (`PropertiesChanged`, `SIGHUP`, `SIGTERM`, `gdbus` EOF), `tuner_lock()` fallback, non-root guard, and `reapply_current_profile()` profile guard.
- Fully aligned [`README.md`](../README.md) with calibrated tables, current CLI flags, fail-closed config semantics, tests, and removal of `power-saver-tuner-resume.service`.
