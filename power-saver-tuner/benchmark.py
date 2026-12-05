#!/usr/bin/env python3
"""Fixed-work A/B and frequency-sweep energy benchmark for power-saver-tuner.

Supports three modes:
  ab      - compares "tuner ON" vs "tuner OFF" (PPD only) per profile
  sweep   - sweeps controlled CPU frequency caps & AMDGPU DPM levels at a fixed PPD profile
  current - measures the current system state only

Workloads are fixed-work or fixed-rate, so results express energy per unit of work
(Joules) together with completion time or latency, instead of instantaneous power alone.

Workloads:
  idle  - average power over a fixed idle window
  burst - fixed-rate periodic work chunks over a fixed window (interactive model)
  st    - fixed amount of work on one process (latency-bound tasks)
  mt    - fixed amount of work on one process per logical CPU (throughput tasks)

Requires root in 'ab' and 'sweep' modes (RAPL counters, sysfs/service control).
The original service state and power profile are restored on exit.
"""
import argparse
import datetime
import glob
import json
import os
import signal
import socket
import statistics
import subprocess
import sys
import threading
import time

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from diagnose import (  # noqa: E402  (sibling module reuse, not deployed)
    CONF_PATH,
    GLOBAL_BOOST_PATH,
    RAPL_ENERGY_PATH,
    RAPL_MAX_RANGE_PATH,
    get_cpu_dirs,
    get_drm_cards,
    is_amdgpu_device,
    read_int,
    read_text,
    sha256_file,
)

DEFAULT_SERVICE = "power-saver-tuner.service"
ALL_PROFILES = ("power-saver", "balanced", "performance")
ALL_WORKLOADS = ("idle", "burst", "st", "mt")
STATE_CPU_ATTRS = (
    "scaling_governor",
    "energy_performance_preference",
    "scaling_min_freq",
    "scaling_max_freq",
    "boost",
)

# Metrics compared in the final summary, per workload: (record key, unit).
SUMMARY_METRICS = {
    "idle": (("rapl_avg_w", "W"), ("amdgpu_avg_w_total", "W"), ("bat_avg_w", "W")),
    "burst": (("rapl_j", "J"), ("bat_j", "J"), ("amdgpu_avg_w_total", "W"),
              ("lat_p95_ms", "ms"), ("missed_slots", "")),
    "st": (("rapl_j", "J"), ("bat_j", "J"), ("duration_s", "s"), ("temp_max_c", "C")),
    "mt": (("rapl_j", "J"), ("bat_j", "J"), ("duration_s", "s"), ("temp_max_c", "C")),
}

# Worker executed in a separate interpreter. One work unit = zlib level-6
# compression of 16 KiB of pseudo-random text + SHA-256 of 64 KiB, which mixes
# branchy integer code with a tight ALU loop and is fully deterministic.
WORKER_CODE = r"""
import hashlib
import json
import sys
import time
import zlib


def _make_text(size):
    words = (b"alpha", b"beta", b"gamma", b"delta", b"omega", b"sigma", b"kappa", b"theta")
    out = bytearray()
    x = 12345
    while len(out) < size:
        x = (x * 1103515245 + 12345) & 0x7FFFFFFF
        out += words[x % len(words)] + b" "
    return bytes(out[:size])


ZLIB_BUF = _make_text(16384)
HASH_BUF = bytes(range(256)) * 256


def work(units):
    for _ in range(units):
        zlib.compress(ZLIB_BUF, 6)
        hashlib.sha256(HASH_BUF).digest()


mode = sys.argv[1]
if mode == "run":
    work(int(sys.argv[2]))
elif mode == "rate":
    seconds = float(sys.argv[2])
    count = 0
    t0 = time.monotonic()
    while time.monotonic() - t0 < seconds:
        work(1)
        count += 1
    print(json.dumps({"rate": count / (time.monotonic() - t0)}))
elif mode == "burst":
    units = int(sys.argv[2])
    period = float(sys.argv[3]) / 1000.0
    duration = float(sys.argv[4])
    latencies = []
    missed = 0
    start = time.monotonic()
    end = start + duration
    next_slot = start
    while True:
        now = time.monotonic()
        if next_slot > now:
            time.sleep(next_slot - now)
        t0 = time.monotonic()
        if t0 >= end:
            break
        work(units)
        t1 = time.monotonic()
        latencies.append((t1 - t0) * 1000.0)
        next_slot += period
        if next_slot < t1:
            # Drop slots that elapsed while the chunk was still running (frame-drop model).
            skipped = int((t1 - next_slot) // period) + 1
            missed += skipped
            next_slot += skipped * period
    print(json.dumps({"latencies_ms": latencies, "missed_slots": missed}))
else:
    sys.exit(2)
"""

_active_procs = []


# ----------------------------------------------------------------------------
# Generic helpers
# ----------------------------------------------------------------------------

def log(msg):
    """Write a prefixed status message to stdout immediately."""
    print(f"[benchmark] {msg}", flush=True)


def run(cmd, timeout=30):
    """Run a command and return (returncode, stripped stdout+stderr)."""
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return res.returncode, ((res.stdout or "") + (res.stderr or "")).strip()
    except FileNotFoundError:
        return 127, f"command not found: {cmd[0]}"
    except subprocess.TimeoutExpired:
        return 124, f"timeout after {timeout}s: {' '.join(cmd)}"


def mean_or_none(values):
    """Return the arithmetic mean of a list, or None if empty."""
    return sum(values) / len(values) if values else None


def percentile(sorted_vals, pct):
    """Return the linearly interpolated percentile of an ascending list, or None."""
    if not sorted_vals:
        return None
    k = (len(sorted_vals) - 1) * pct / 100.0
    lo = int(k)
    hi = min(lo + 1, len(sorted_vals) - 1)
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (k - lo)


def fmt(value, spec=".2f"):
    """Format a number or return 'n/a' for None."""
    return "n/a" if value is None else format(value, spec)


def write_sysfs(path, value):
    """Write a value to a sysfs file, raising RuntimeError on failure."""
    try:
        with open(path, "w") as f:
            f.write(f"{value}\n")
    except OSError as e:
        raise RuntimeError(f"failed writing '{value}' to {path}: {e}") from e


# ----------------------------------------------------------------------------
# Telemetry sources
# ----------------------------------------------------------------------------

def find_hwmon_by_name(name):
    """Return the first /sys/class/hwmon directory whose 'name' matches, or None."""
    for hw_dir in sorted(glob.glob("/sys/class/hwmon/hwmon*")):
        if read_text(os.path.join(hw_dir, "name")) == name:
            return hw_dir
    return None


def find_gpu_power_files():
    """Return {card_name: {"path", "label"}} for amdgpu hwmon power sensors (microwatts).

    On APUs the sensor is usually labeled 'PPT' and reports whole-SoC socket
    power (CPU + iGPU), not GPU-only power. On discrete GPUs it is board power.
    """
    files = {}
    for card_name, card_dir in get_drm_cards():
        if not is_amdgpu_device(card_dir):
            continue
        for hw_dir in sorted(glob.glob(os.path.join(card_dir, "hwmon", "hwmon*"))):
            for fname in ("power1_average", "power1_input"):
                path = os.path.join(hw_dir, fname)
                if read_int(path)[0] is not None:
                    label = read_text(os.path.join(hw_dir, "power1_label"))
                    files[card_name] = {"path": path, "label": "" if label.startswith("<ERR:") else label}
                    break
            if card_name in files:
                break
    return files


def read_battery_power_w(bat_dirs):
    """Return total discharge power in W across discharging batteries, or None."""
    total = 0.0
    found = False
    for bat in bat_dirs:
        if read_text(os.path.join(bat, "status")) != "Discharging":
            continue
        power_uw, _ = read_int(os.path.join(bat, "power_now"))
        if power_uw is None:
            current_ua, _ = read_int(os.path.join(bat, "current_now"))
            voltage_uv, _ = read_int(os.path.join(bat, "voltage_now"))
            if current_ua is None or voltage_uv is None:
                continue
            power_uw = abs(current_ua) * voltage_uv / 1e6
        total += abs(power_uw) / 1e6
        found = True
    return total if found else None


def ac_online():
    """Return True/False for the first Mains power supply, or None if absent."""
    for ps_dir in sorted(glob.glob("/sys/class/power_supply/*")):
        if read_text(os.path.join(ps_dir, "type")) == "Mains":
            return read_text(os.path.join(ps_dir, "online")) == "1"
    return None


def read_tctl_c(k10temp_dir):
    """Return k10temp Tctl in degrees Celsius, or None if unavailable."""
    if not k10temp_dir:
        return None
    milli_c, _ = read_int(os.path.join(k10temp_dir, "temp1_input"))
    return milli_c / 1000.0 if milli_c is not None else None


def read_cpu_freqs_mhz(cpu_dirs):
    """Return (mean_mhz, peak_core_mhz) from cpuinfo_avg_freq (fallback scaling_cur_freq)."""
    values = []
    for cpu_dir in cpu_dirs:
        khz, _ = read_int(os.path.join(cpu_dir, "cpuinfo_avg_freq"))
        if khz is None:
            khz, _ = read_int(os.path.join(cpu_dir, "scaling_cur_freq"))
        if khz is not None:
            values.append(khz)
    if not values:
        return None, None
    return (sum(values) / len(values)) / 1000.0, max(values) / 1000.0


class Sensors:
    """Telemetry sources discovered once at startup."""

    def __init__(self):
        self.cpu_dirs = get_cpu_dirs()
        self.k10temp = find_hwmon_by_name("k10temp")
        self.gpu_power = find_gpu_power_files()
        self.batteries = sorted(glob.glob("/sys/class/power_supply/BAT*"))
        rapl_range, _ = read_int(RAPL_MAX_RANGE_PATH)
        self.rapl_range = rapl_range if rapl_range and rapl_range > 0 else None
        self.rapl_ok = read_int(RAPL_ENERGY_PATH)[0] is not None


class Sampler(threading.Thread):
    """Background sampler accumulating RAPL energy and averaging auxiliary sensors.

    RAPL is accumulated incrementally so counter wrap-around is handled even on
    long runs. The sampling interval is kept coarse (default 1 s) to avoid
    perturbing idle measurements with frequent wakeups.
    """

    def __init__(self, sensors, interval, track_freq):
        super().__init__(daemon=True)
        self.sensors = sensors
        self.interval = interval
        self.track_freq = track_freq
        self._stop_evt = threading.Event()
        self._rapl_prev = None
        self.rapl_uj = 0
        self.rapl_unresolved_wraps = 0
        self.gpu_w = {card: [] for card in sensors.gpu_power}
        self.bat_w = []
        self.temps = []
        self.freqs_mean = []
        self.freqs_peak = []
        self.t_start = None
        self.t_end = None

    def _sample(self):
        s = self.sensors
        if s.rapl_ok:
            cur, _ = read_int(RAPL_ENERGY_PATH)
            if cur is not None:
                if self._rapl_prev is not None:
                    delta = cur - self._rapl_prev
                    if delta < 0:
                        if s.rapl_range:
                            delta += s.rapl_range
                        else:
                            delta = 0
                            self.rapl_unresolved_wraps += 1
                    self.rapl_uj += delta
                self._rapl_prev = cur
        for card, sensor in s.gpu_power.items():
            micro_w, _ = read_int(sensor["path"])
            if micro_w is not None:
                self.gpu_w[card].append(micro_w / 1e6)
        bat = read_battery_power_w(s.batteries)
        if bat is not None:
            self.bat_w.append(bat)
        temp = read_tctl_c(s.k10temp)
        if temp is not None:
            self.temps.append(temp)
        if self.track_freq:
            mean_mhz, peak_mhz = read_cpu_freqs_mhz(s.cpu_dirs)
            if mean_mhz is not None:
                self.freqs_mean.append(mean_mhz)
            if peak_mhz is not None:
                self.freqs_peak.append(peak_mhz)

    def run(self):
        while not self._stop_evt.wait(self.interval):
            self._sample()

    def begin(self):
        """Take the initial sample and start background sampling."""
        self._sample()
        self.t_start = time.monotonic()
        self.start()

    def finish(self):
        """Stop sampling, take the final sample, and return the aggregated result."""
        self.t_end = time.monotonic()
        self._stop_evt.set()
        self.join()
        self._sample()
        return self.result()

    def result(self):
        elapsed = self.t_end - self.t_start
        gpu_means = {card: mean_or_none(vals) for card, vals in self.gpu_w.items()}
        known_gpu = [v for v in gpu_means.values() if v is not None]
        bat_avg_w = mean_or_none(self.bat_w)
        res = {
            "elapsed_s": elapsed,
            "rapl_j": None,
            "rapl_avg_w": None,
            "amdgpu_avg_w": gpu_means,
            "amdgpu_avg_w_total": sum(known_gpu) if known_gpu else None,
            "bat_avg_w": bat_avg_w,
            "bat_j": None,
            "temp_start_c": self.temps[0] if self.temps else None,
            "temp_max_c": max(self.temps) if self.temps else None,
        }
        if self.sensors.rapl_ok and elapsed > 0:
            joules = self.rapl_uj / 1e6
            res["rapl_j"] = joules
            res["rapl_avg_w"] = joules / elapsed
            if self.rapl_unresolved_wraps:
                res["rapl_unresolved_wraps"] = self.rapl_unresolved_wraps
        bat_j_raw = bat_avg_w * elapsed if (bat_avg_w is not None and elapsed > 0) else None
        if bat_j_raw is not None and res["rapl_j"] is not None and bat_j_raw < res["rapl_j"] * 0.98:
            res["bat_j_ec_lag_raw"] = bat_j_raw
        else:
            res["bat_j"] = bat_j_raw
        if self.track_freq:
            res["freq_mean_mhz"] = mean_or_none(self.freqs_mean)
            res["freq_max_mhz"] = max(self.freqs_mean) if self.freqs_mean else None
            res["freq_peak_core_mean_mhz"] = mean_or_none(self.freqs_peak)
            res["freq_peak_core_max_mhz"] = max(self.freqs_peak) if self.freqs_peak else None
        return res


# ----------------------------------------------------------------------------
# Worker processes
# ----------------------------------------------------------------------------

def spawn_worker(*worker_args):
    """Start a benchmark worker interpreter and track it for cleanup."""
    proc = subprocess.Popen(
        [sys.executable, "-c", WORKER_CODE, *map(str, worker_args)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    _active_procs.append(proc)
    return proc


def reap(proc, timeout):
    """Wait for a worker, untrack it, and return stdout; raise on failure."""
    out, err = proc.communicate(timeout=timeout)
    _active_procs.remove(proc)
    if proc.returncode != 0:
        raise RuntimeError(f"worker failed (rc={proc.returncode}): {err.strip()}")
    return out


def kill_all_workers():
    """Kill any still-running worker processes."""
    for proc in list(_active_procs):
        try:
            if proc.poll() is None:
                proc.kill()
            proc.wait(timeout=3)
        except Exception:
            pass
    _active_procs.clear()


# ----------------------------------------------------------------------------
# Workloads
# ----------------------------------------------------------------------------

def measure_idle(sensors, args):
    """Measure average power over a fixed idle window."""
    smp = Sampler(sensors, args.sample_interval, track_freq=False)
    smp.begin()
    time.sleep(args.idle_seconds)
    return smp.finish()


def measure_burst(sensors, args, burst_units):
    """Run fixed-rate work chunks for a fixed window; report energy and chunk latency."""
    smp = Sampler(sensors, args.sample_interval, track_freq=True)
    smp.begin()
    try:
        proc = spawn_worker("burst", burst_units, args.burst_period_ms, args.burst_seconds)
        out = reap(proc, timeout=args.burst_seconds * 4 + 30)
    finally:
        res = smp.finish()
    data = json.loads(out)
    lat = sorted(data["latencies_ms"])
    res.update({
        "burst_units": burst_units,
        "chunks": len(lat),
        "missed_slots": data["missed_slots"],
        "lat_p50_ms": percentile(lat, 50),
        "lat_p95_ms": percentile(lat, 95),
        "lat_max_ms": lat[-1] if lat else None,
    })
    return res


def measure_fixed_work(sensors, args, work_units, workers):
    """Run a fixed amount of work on N worker processes; report energy and duration."""
    smp = Sampler(sensors, args.sample_interval, track_freq=True)
    smp.begin()
    try:
        t0 = time.monotonic()
        procs = [spawn_worker("run", work_units) for _ in range(workers)]
        for proc in procs:
            reap(proc, timeout=args.work_timeout)
        duration = time.monotonic() - t0
    finally:
        res = smp.finish()
    res.update({"duration_s": duration, "workers": workers, "units_per_worker": work_units})
    return res


def run_workload(name, sensors, args, work_units, burst_units):
    """Dispatch a single workload measurement by name."""
    if name == "idle":
        return measure_idle(sensors, args)
    if name == "burst":
        return measure_burst(sensors, args, burst_units)
    if name == "st":
        return measure_fixed_work(sensors, args, work_units, 1)
    if name == "mt":
        return measure_fixed_work(sensors, args, work_units, os.cpu_count() or 1)
    raise ValueError(f"unknown workload: {name}")


def calibrate(args):
    """Measure single-worker throughput and derive fixed work sizes."""
    proc = spawn_worker("rate", 2.0)
    rate = json.loads(reap(proc, timeout=60))["rate"]
    work_units = max(1, round(rate * args.work_seconds))
    burst_units = max(1, round(rate * args.burst_chunk_ms / 1000.0))
    return rate, work_units, burst_units


# ----------------------------------------------------------------------------
# Profile, service, and system state control
# ----------------------------------------------------------------------------

def get_profile():
    """Return the active power-profiles-daemon profile, or None."""
    rc, out = run(["powerprofilesctl", "get"])
    return out if rc == 0 and out else None


def set_profile(profile):
    """Set the active power profile; raise on failure."""
    rc, out = run(["powerprofilesctl", "set", profile])
    if rc != 0:
        raise RuntimeError(f"powerprofilesctl set {profile} failed: {out}")


def reselect_profile(profile):
    """Switch away and back so PPD and the tuner both re-apply the target profile."""
    other = "power-saver" if profile == "balanced" else "balanced"
    set_profile(other)
    time.sleep(0.5)
    set_profile(profile)


def service_is_loaded(name):
    rc, out = run(["systemctl", "show", "-p", "LoadState", "--value", name])
    return rc == 0 and out == "loaded"


def service_is_active(name):
    return run(["systemctl", "is-active", "--quiet", name])[0] == 0


def set_service_state(name, active):
    """Start or stop a systemd service and verify the resulting state."""
    if service_is_active(name) == active:
        return
    rc, out = run(["systemctl", "start" if active else "stop", name], timeout=60)
    if rc != 0:
        raise RuntimeError(f"systemctl {'start' if active else 'stop'} {name} failed: {out}")
    if service_is_active(name) != active:
        raise RuntimeError(f"{name} did not reach {'active' if active else 'inactive'} state")


def _parse_mhz_token(token):
    """Parse an integer MHz token in [400, 10000], rejecting likely kHz mistakes."""
    try:
        mhz = int(token)
    except ValueError as e:
        raise ValueError(f"invalid sweep cap '{token}' (expected nonlin, base, boost, or MHz integer)") from e
    if not (400 <= mhz <= 10000):
        raise ValueError(f"sweep cap '{token}' out of MHz range [400, 10000] (use MHz, not kHz)")
    return mhz


def auto_sweep_caps(sensors):
    """Derive evenly spaced CPU frequency sweep points from sysfs hardware bounds."""
    if not sensors.cpu_dirs:
        return ["nonlin", "base", "boost"]
    cpu0 = sensors.cpu_dirs[0]
    nonlin_khz, _ = read_int(os.path.join(cpu0, "amd_pstate_lowest_nonlinear_freq"))
    nonlin_mhz = round(nonlin_khz / 1000.0) if (nonlin_khz and nonlin_khz > 0) else None

    nom_mhz, _ = read_int(os.path.join(cpu0, "acpi_cppc", "nominal_freq"))
    if nom_mhz and nom_mhz > 0:
        base_mhz = nom_mhz
    else:
        max_khz, _ = read_int(os.path.join(cpu0, "cpuinfo_max_freq"))
        boost_val, _ = read_int(os.path.join(cpu0, "boost"))
        if boost_val is None:
            boost_val, _ = read_int(GLOBAL_BOOST_PATH)
        if max_khz and max_khz > 0:
            base_mhz = round(max_khz / 1000.0) if boost_val == 0 else round(max_khz * 0.7 / 1000.0)
        else:
            base_mhz = None

    caps = ["nonlin"]
    if nonlin_mhz and base_mhz and base_mhz > nonlin_mhz + 300:
        span = base_mhz - nonlin_mhz
        for frac in (0.25, 0.50, 0.75):
            mhz = round((nonlin_mhz + frac * span) / 100.0) * 100
            if mhz - nonlin_mhz >= 150 and base_mhz - mhz >= 150:
                label = f"{mhz}MHz"
                if label not in caps:
                    caps.append(label)
    caps.extend(["base", "boost"])
    return caps


def parse_sweep_caps(raw, sensors):
    """Parse --sweep-caps ('auto' or comma-separated nonlin/base/boost/MHz)."""
    if raw.strip().lower() == "auto":
        return auto_sweep_caps(sensors)
    caps = []
    for tok in (t.strip() for t in raw.split(",")):
        if not tok:
            continue
        low = tok.lower()
        item = low if low in ("nonlin", "base", "boost") else f"{_parse_mhz_token(tok)}MHz"
        if item not in caps:
            caps.append(item)
    if not caps:
        raise ValueError("at least one sweep cap is required")
    return caps


def build_sweep_specs(args, sensors):
    """Return ordered list of (label, cap_spec, gpu_dpm) tuples for sweep mode."""
    caps = parse_sweep_caps(args.sweep_caps, sensors)
    single_gpu = len(args.sweep_gpu) == 1
    specs = []
    for gpu_dpm in args.sweep_gpu:
        for cap_spec in caps:
            label = cap_spec if single_gpu else f"{cap_spec}+gpu:{gpu_dpm}"
            specs.append((label, cap_spec, gpu_dpm))
    return specs


def _set_cpu_boost(sensors, enabled):
    """Set CPU boost, preferring per-policy controls while keeping global boost at 1."""
    target = 1 if enabled else 0
    policy_boosts = [os.path.join(d, "boost") for d in sensors.cpu_dirs
                     if os.path.exists(os.path.join(d, "boost"))]
    if policy_boosts:
        if os.path.exists(GLOBAL_BOOST_PATH):
            write_sysfs(GLOBAL_BOOST_PATH, 1)
        for path in policy_boosts:
            write_sysfs(path, target)
    elif os.path.exists(GLOBAL_BOOST_PATH):
        write_sysfs(GLOBAL_BOOST_PATH, target)


def _detect_base_khz(sensors):
    """Return nominal base frequency in kHz from ACPI CPPC, or None if unavailable."""
    if not sensors.cpu_dirs:
        return None
    cpu0 = sensors.cpu_dirs[0]
    nom_mhz, _ = read_int(os.path.join(cpu0, "acpi_cppc", "nominal_freq"))
    if nom_mhz and nom_mhz > 0:
        return nom_mhz * 1000
    return None


def apply_sweep_point(sensors, profile, cap_spec, gpu_dpm):
    """Apply a controlled (profile, CPU cap, AMDGPU DPM) point directly to sysfs."""
    reselect_profile(profile)
    time.sleep(0.5)

    # Always write boost BEFORE reading cpuinfo_max_freq, because disabling boost
    # lowers cpuinfo_max_freq from max turbo to nominal base on amd-pstate-epp.
    # Enable boost for 'boost' and for numeric MHz caps above nominal base.
    enable_boost = cap_spec == "boost"
    if not enable_boost and cap_spec.endswith("MHz"):
        req_khz = int(cap_spec[:-3]) * 1000
        base_khz = _detect_base_khz(sensors)
        if base_khz is None and sensors.cpu_dirs:
            _set_cpu_boost(sensors, False)
            base_khz, _ = read_int(os.path.join(sensors.cpu_dirs[0], "cpuinfo_max_freq"))
        if base_khz is not None and req_khz > base_khz:
            enable_boost = True

    _set_cpu_boost(sensors, enable_boost)

    for cpu_dir in sensors.cpu_dirs:
        min_f, _ = read_int(os.path.join(cpu_dir, "cpuinfo_min_freq"))
        max_f, _ = read_int(os.path.join(cpu_dir, "cpuinfo_max_freq"))
        if cap_spec in ("boost", "base"):
            target = max_f
        elif cap_spec == "nonlin":
            target = read_int(os.path.join(cpu_dir, "amd_pstate_lowest_nonlinear_freq"))[0] or min_f
        elif cap_spec.endswith("MHz"):
            target = int(cap_spec[:-3]) * 1000
        else:
            raise ValueError(f"unknown sweep cap spec: {cap_spec}")

        if target is None:
            continue
        if min_f is not None and target < min_f:
            target = min_f
        if max_f is not None and target > max_f:
            target = max_f
        cur_min, _ = read_int(os.path.join(cpu_dir, "scaling_min_freq"))
        if cur_min is not None and target < cur_min:
            write_sysfs(os.path.join(cpu_dir, "scaling_min_freq"), target)
        write_sysfs(os.path.join(cpu_dir, "scaling_max_freq"), target)

    for _, card_dir in get_drm_cards():
        if is_amdgpu_device(card_dir):
            perf_path = os.path.join(card_dir, "power_dpm_force_performance_level")
            if os.path.exists(perf_path):
                write_sysfs(perf_path, gpu_dpm)


def restore_hardware_after_sweep(sensors):
    """Best-effort restore of CPU boost, max frequency, and AMDGPU DPM after sweep."""
    try:
        _set_cpu_boost(sensors, True)
    except RuntimeError as e:
        log(f"WARNING: failed restoring CPU boost: {e}")

    for cpu_dir in sensors.cpu_dirs:
        max_f, _ = read_int(os.path.join(cpu_dir, "cpuinfo_max_freq"))
        if max_f is not None:
            try:
                write_sysfs(os.path.join(cpu_dir, "scaling_max_freq"), max_f)
            except RuntimeError as e:
                log(f"WARNING: failed restoring scaling_max_freq on {cpu_dir}: {e}")

    for _, card_dir in get_drm_cards():
        if is_amdgpu_device(card_dir):
            perf_path = os.path.join(card_dir, "power_dpm_force_performance_level")
            if os.path.exists(perf_path):
                try:
                    write_sysfs(perf_path, "auto")
                except RuntimeError as e:
                    log(f"WARNING: failed restoring AMDGPU DPM on {card_dir}: {e}")


def snapshot_state(sensors):
    """Capture the tunable CPU/GPU state relevant to the A/B comparison."""
    state = {"profile": get_profile(), "global_boost": read_text(GLOBAL_BOOST_PATH)}
    for attr in STATE_CPU_ATTRS:
        state[attr] = sorted({read_text(os.path.join(d, attr)) for d in sensors.cpu_dirs})
    state["gpu_dpm"] = {
        name: read_text(os.path.join(card_dir, "power_dpm_force_performance_level"))
        for name, card_dir in get_drm_cards()
        if is_amdgpu_device(card_dir)
    }
    return state


def wait_settled(sensors, stable_s=1.5, timeout_s=15.0, poll_s=0.25):
    """Poll state until it is unchanged for stable_s; return (state, settled)."""
    deadline = time.monotonic() + timeout_s
    last = snapshot_state(sensors)
    stable_since = time.monotonic()
    while time.monotonic() < deadline:
        time.sleep(poll_s)
        cur = snapshot_state(sensors)
        if cur != last:
            last = cur
            stable_since = time.monotonic()
        elif time.monotonic() - stable_since >= stable_s:
            return cur, True
    return last, False


class ThermalTracker:
    """Tracks observed resting Tctl so cooldown targets adapt downward if cooled."""

    def __init__(self, baseline=None):
        self.baseline = baseline

    def update(self, temp):
        if temp is not None:
            self.baseline = temp if self.baseline is None else min(self.baseline, temp)


def initial_thermal_settle(sensors, max_wait, stable_window=6.0, max_delta=0.5):
    """Wait briefly before baseline capture if Tctl is still actively dropping."""
    if not sensors.k10temp:
        return
    limit = min(max_wait, 30.0)
    if limit <= 0:
        return
    start = time.monotonic()
    deadline = start + limit
    history = []
    while True:
        now = time.monotonic()
        temp = read_tctl_c(sensors.k10temp)
        if temp is None:
            return
        history.append((now, temp))
        if now - start >= stable_window and len(history) >= 4:
            if abs(history[-4][1] - temp) <= max_delta:
                return
        if now >= deadline:
            return
        time.sleep(min(2.0, max(0.0, deadline - time.monotonic())))


def cooldown(sensors, seconds, tracker, cool_target, cool_margin, max_wait):
    """Sleep a fixed time, then wait until Tctl reaches target or stops dropping."""
    t0 = time.monotonic()
    if seconds > 0:
        time.sleep(seconds)
    if not sensors.k10temp or (cool_target is None and cool_margin < 0):
        return time.monotonic() - t0

    wait_start = time.monotonic()
    deadline = wait_start + max_wait
    history = []
    while True:
        now = time.monotonic()
        temp = read_tctl_c(sensors.k10temp)
        if temp is None:
            break
        tracker.update(temp)
        history.append((now, temp))
        target = cool_target if cool_target is not None else (
            tracker.baseline + cool_margin if tracker.baseline is not None else None
        )
        if target is not None and temp <= target:
            break
        # Exit if cooling stalled (<= 0.5 C drop over last ~6 s) so ambient shifts don't stall runs.
        if (now - wait_start) >= 6.0 and len(history) >= 4 and (history[-4][1] - temp) <= 0.5:
            break
        if now >= deadline:
            break
        time.sleep(min(2.0, max(0.0, deadline - time.monotonic())))
    return time.monotonic() - t0


def measure_baseline_temp(sensors, samples=3, interval=1.0):
    """Return the minimum Tctl over a short idle window, or None."""
    values = []
    for i in range(samples):
        temp = read_tctl_c(sensors.k10temp)
        if temp is not None:
            values.append(temp)
        if i < samples - 1:
            time.sleep(interval)
    return min(values) if values else None


# ----------------------------------------------------------------------------
# Planning and reporting
# ----------------------------------------------------------------------------

def build_plan(args, sweep_specs=None):
    """Return the ordered list of (rep, profile, condition) cells."""
    cells = []
    for rep in range(args.reps):
        if args.mode == "current":
            cells.append((rep, None, "current"))
        elif args.mode == "sweep":
            ordered = sweep_specs if rep % 2 == 0 else list(reversed(sweep_specs))
            for label, _, _ in ordered:
                cells.append((rep, args.sweep_profile, label))
        else:
            for idx, profile in enumerate(args.profiles):
                order = ("on", "off") if (rep + idx) % 2 == 0 else ("off", "on")
                for cond in order:
                    cells.append((rep, profile, cond))
    return cells


def estimate_seconds(args, n_cells):
    """Return a rough total duration estimate (fixed-work runs assume ~2.5x slowdown)."""
    per_cell = 8.0
    for wl in args.workloads:
        per_cell += args.cooldown
        if wl == "idle":
            per_cell += args.idle_seconds
        elif wl == "burst":
            per_cell += args.burst_seconds
        else:
            per_cell += args.work_seconds * 2.5
    return n_cells * per_cell


def summarize(records, conditions):
    """Aggregate per (profile, workload, metric) the median/min/max for each condition."""
    groups = {}
    profiles = []
    for rec in records:
        groups.setdefault((rec["profile"], rec["workload"], rec["condition"]), []).append(rec)
        if rec["profile"] not in profiles:
            profiles.append(rec["profile"])

    rows = []
    for profile in profiles:
        for wl in ALL_WORKLOADS:
            for metric, unit in SUMMARY_METRICS[wl]:
                row = {"profile": profile, "workload": wl, "metric": metric, "unit": unit}
                for cond in conditions:
                    vals = [r[metric] for r in groups.get((profile, wl, cond), []) if r.get(metric) is not None]
                    row[cond] = (
                        {"median": statistics.median(vals), "min": min(vals), "max": max(vals), "n": len(vals)}
                        if vals else None
                    )
                if all(row[cond] is None for cond in conditions):
                    continue
                if row.get("on") and row.get("off") and row["off"]["median"]:
                    row["delta_pct"] = (row["on"]["median"] - row["off"]["median"]) / row["off"]["median"] * 100.0
                rows.append(row)
    return rows


def print_summary(rows, conditions):
    """Print the aggregated comparison table."""
    print()
    print("=== SUMMARY: median [min-max] across repetitions ===")
    if "on" in conditions:
        print("delta% = (ON - OFF) / OFF; negative means lower with the tuner running.")
    header = f"{'profile':<12} {'workload':<8} {'metric':<22}"
    header += "".join(f" {cond.upper():>28}" for cond in conditions)
    if "on" in conditions:
        header += f" {'delta%':>8}"
    print(header)
    for row in rows:
        label = row["metric"] + (f" [{row['unit']}]" if row["unit"] else "")
        line = f"{row['profile']:<12} {row['workload']:<8} {label:<22}"
        for cond in conditions:
            cell = row.get(cond)
            text = "n/a" if cell is None else f"{cell['median']:.2f} [{cell['min']:.2f}-{cell['max']:.2f}]"
            line += f" {text:>28}"
        if "on" in conditions:
            line += f" {fmt(row.get('delta_pct'), '+.1f'):>8}"
        print(line)


def _sweep_ref_condition(condition_order):
    """Choose the reference point for sweep delta% comparisons."""
    for candidate in ("base", "base+gpu:auto", "boost", "boost+gpu:auto"):
        if candidate in condition_order:
            return candidate
    return condition_order[0] if condition_order else None


def print_sweep_summary(records, condition_order):
    """Print one vertical comparison table per workload for sweep mode."""
    if not records:
        return
    by_wl = {}
    for rec in records:
        by_wl.setdefault((rec["workload"], rec["condition"]), []).append(rec)

    ref_cond = _sweep_ref_condition(condition_order)
    has_bat = any(r.get("bat_avg_w") is not None for r in records)

    print()
    print(f"=== SWEEP SUMMARY: medians across repetitions (delta vs '{ref_cond}') ===")
    for wl in ALL_WORKLOADS:
        if not any(k[0] == wl for k in by_wl):
            continue
        print(f"\n-- {wl} --")
        cols = [f"{'point':<18}"]
        if wl != "idle":
            cols.append(f"{'rapl_j':>8}")
        cols.extend([f"{'rapl_W':>7}", f"{'amdgpu_W':>8}"])
        if has_bat:
            cols.append(f"{'bat_W' if wl == 'idle' else 'bat_J':>8}")
        if wl in ("st", "mt"):
            cols.append(f"{'dur_s':>7}")
        elif wl == "burst":
            cols.extend([f"{'p95_ms':>7}", f"{'miss':>5}"])
        cols.extend([f"{'Tmax_C':>7}", f"{'peak_MHz':>8}", f"{'dW%' if wl == 'idle' else 'dJ%':>7}"])
        print(" ".join(cols))

        ref_key = "rapl_avg_w" if wl == "idle" else "rapl_j"
        ref_runs = by_wl.get((wl, ref_cond), [])
        ref_vals = [r[ref_key] for r in ref_runs if r.get(ref_key) is not None]
        ref_med = statistics.median(ref_vals) if ref_vals else None

        def med(runs, key):
            vals = [r[key] for r in runs if r.get(key) is not None]
            return statistics.median(vals) if vals else None

        for cond in condition_order:
            runs = by_wl.get((wl, cond), [])
            if not runs:
                continue
            row = [f"{cond:<18}"]
            if wl != "idle":
                row.append(f"{fmt(med(runs, 'rapl_j'), '.1f'):>8}")
            row.extend([
                f"{fmt(med(runs, 'rapl_avg_w'), '.2f'):>7}",
                f"{fmt(med(runs, 'amdgpu_avg_w_total'), '.2f'):>8}",
            ])
            if has_bat:
                bkey = "bat_avg_w" if wl == "idle" else "bat_j"
                row.append(f"{fmt(med(runs, bkey), '.2f' if wl == 'idle' else '.1f'):>8}")
            if wl in ("st", "mt"):
                row.append(f"{fmt(med(runs, 'duration_s'), '.2f'):>7}")
            elif wl == "burst":
                row.extend([
                    f"{fmt(med(runs, 'lat_p95_ms'), '.1f'):>7}",
                    f"{fmt(med(runs, 'missed_slots'), '.0f'):>5}",
                ])
            cur_ref = med(runs, ref_key)
            delta = ((cur_ref - ref_med) / ref_med * 100.0) if (cur_ref is not None and ref_med) else None
            row.extend([
                f"{fmt(med(runs, 'temp_max_c'), '.1f'):>7}",
                f"{fmt(med(runs, 'freq_peak_core_mean_mhz'), '.0f'):>8}",
                f"{fmt(delta, '+.1f'):>7}",
            ])
            print(" ".join(row))


def describe(rec):
    """Return a one-line human-readable description of a workload record."""
    parts = [f"{rec['workload']:<5}"]
    if rec.get("rapl_j") is not None:
        parts.append(f"{rec['rapl_j']:.1f} J ({rec['rapl_avg_w']:.2f} W avg)")
    if rec["workload"] in ("st", "mt"):
        parts.append(f"{rec['duration_s']:.2f} s")
    if rec["workload"] == "burst":
        parts.append(f"p95 {fmt(rec['lat_p95_ms'], '.1f')} ms, missed {rec['missed_slots']}")
    if rec.get("amdgpu_avg_w_total") is not None:
        parts.append(f"amdgpu {rec['amdgpu_avg_w_total']:.2f} W")
    if rec["workload"] != "idle" and rec.get("bat_j") is not None:
        parts.append(f"battery {rec['bat_j']:.1f} J ({rec['bat_avg_w']:.2f} W)")
    elif rec.get("bat_avg_w") is not None:
        parts.append(f"battery {rec['bat_avg_w']:.2f} W")
    if rec.get("freq_peak_core_mean_mhz") is not None:
        parts.append(f"peak {rec['freq_peak_core_mean_mhz']:.0f} MHz")
    if rec.get("temp_max_c") is not None:
        parts.append(f"Tmax {rec['temp_max_c']:.1f} C")
    return " | ".join(parts)


def sanity_warnings(records, cells_meta):
    """Return warnings about confounders and ineffective A/B conditions."""
    warnings = []
    for meta in cells_meta:
        if not meta["settled"]:
            warnings.append(
                f"State did not settle before rep={meta['rep'] + 1} profile={meta['profile']} "
                f"tuner={meta['condition']}; results for that cell may be mixed."
            )
    states = {}
    for meta in cells_meta:
        if meta["condition"] in ("on", "off"):
            states.setdefault(meta["profile"], {}).setdefault(meta["condition"], meta["state"])
    for profile, by_cond in states.items():
        if "on" in by_cond and "off" in by_cond and by_cond["on"] == by_cond["off"]:
            warnings.append(
                f"Tuner ON and OFF states are identical for '{profile}': the tuner had no "
                f"observable effect, so differences are noise."
            )
    drifted = []
    idle_groups = {}
    for rec in records:
        before, after = rec.get("state_before"), rec.get("state_after")
        if before and after and before != after:
            keys = sorted(k for k in before if before.get(k) != after.get(k))
            drifted.append(f"rep={rec['rep'] + 1} {rec['profile']}/{rec['condition']}/{rec['workload']} ({','.join(keys)})")
        if rec.get("workload") == "idle":
            idle_groups.setdefault((rec["profile"], rec["condition"]), []).append(rec)
    if drifted:
        warnings.append(f"Mid-run sysfs state drift detected in {len(drifted)} run(s): {'; '.join(drifted[:5])}")
    for (profile, cond), runs in idle_groups.items():
        if len(runs) < 2:
            continue
        for metric in ("rapl_avg_w", "amdgpu_avg_w_total"):
            vals = [r[metric] for r in runs if r.get(metric) is not None]
            if len(vals) >= 2 and min(vals) > 0 and max(vals) / min(vals) > 1.20:
                warnings.append(
                    f"High idle variance on {profile}/{cond} {metric} "
                    f"({min(vals):.2f}-{max(vals):.2f} W; possible display wake or background task)."
                )
    ac_states = {r.get("ac_online") for r in records}
    if len(ac_states) > 1:
        warnings.append("AC adapter state changed during the campaign; PPD and power draw differ on battery.")
    ec_lag_count = sum(
        1 for r in records
        if r.get("bat_j_ec_lag_raw") is not None
        or (r.get("bat_j") is not None and r.get("rapl_j") is not None and r["bat_j"] < r["rapl_j"] * 0.98)
    )
    if ec_lag_count:
        warnings.append(
            f"Battery EC lag detected on {ec_lag_count} run(s) (measured battery J < RAPL package J); "
            f"bat_j omitted for those runs — use RAPL + steady-state overhead instead."
        )
    if records and all(r.get("rapl_j") is None for r in records):
        warnings.append("RAPL energy was unavailable (run as root); energy metrics are missing.")
    return warnings


# ----------------------------------------------------------------------------
# CLI
# ----------------------------------------------------------------------------

def csv_choice(allowed):
    """Build an argparse type parsing a comma-separated subset of allowed values."""
    def parse(value):
        items = []
        for item in (v.strip() for v in value.split(",")):
            if not item:
                continue
            if item not in allowed:
                raise argparse.ArgumentTypeError(f"'{item}' not in {', '.join(allowed)}")
            if item not in items:
                items.append(item)
        if not items:
            raise argparse.ArgumentTypeError("at least one value is required")
        return items
    return parse


def positive_float(value):
    num = float(value)
    if not (0.0 < num < float("inf")):
        raise argparse.ArgumentTypeError("must be a finite number > 0")
    return num


def non_negative_float(value):
    num = float(value)
    if not (0.0 <= num < float("inf")):
        raise argparse.ArgumentTypeError("must be a finite number >= 0")
    return num


def positive_int(value):
    num = int(value)
    if num <= 0:
        raise argparse.ArgumentTypeError("must be an integer > 0")
    return num


def default_out_filename(args, stamp):
    """Build a chronological, self-classified filename: <YYYYMMDD-HHMMSS>-<host>-<purpose>.json."""
    host_safe = "".join(ch for ch in socket.gethostname() if ch.isalnum() or ch in "._-") or "host"
    if args.mode == "sweep":
        has_gpu_sweep = any(g != "auto" for g in args.sweep_gpu)
        if has_gpu_sweep and args.sweep_caps == "base":
            purpose = "gpu-sweep"
        elif not has_gpu_sweep:
            purpose = "cpu-sweep"
        else:
            purpose = "sweep"
    else:
        purpose = args.mode
    return f"{stamp}-{host_safe}-{purpose}.json"


def parse_args():
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    parser = argparse.ArgumentParser(
        description="Fixed-work A/B energy benchmark: power-saver-tuner ON vs OFF (PPD only)"
    )
    parser.add_argument("--mode", choices=("ab", "sweep", "current"), default="ab",
                        help="'ab' toggles tuner ON/OFF; 'sweep' tests CPU caps & GPU DPM; 'current' measures current state")
    parser.add_argument("--profiles", type=csv_choice(ALL_PROFILES), default=["power-saver", "balanced"],
                        help="Comma-separated profiles to test in 'ab' mode (default: power-saver,balanced)")
    parser.add_argument("--sweep-profile", choices=ALL_PROFILES, default="balanced",
                        help="PPD profile held constant during --mode sweep (default: balanced)")
    parser.add_argument("--sweep-caps", default="auto",
                        help="Comma-separated CPU caps for sweep: auto, nonlin, base, boost, or MHz (e.g. 1600,2000)")
    parser.add_argument("--sweep-gpu", type=csv_choice(("auto", "low")), default=["auto"],
                        help="Comma-separated AMDGPU DPM levels for sweep (default: auto)")
    parser.add_argument("--workloads", type=csv_choice(ALL_WORKLOADS), default=list(ALL_WORKLOADS),
                        help="Comma-separated workloads (default: idle,burst,st,mt)")
    parser.add_argument("--reps", type=positive_int, default=3, help="Repetitions per cell (default: 3)")
    parser.add_argument("--idle-seconds", type=positive_float, default=30.0, help="Idle window (default: 30)")
    parser.add_argument("--burst-seconds", type=positive_float, default=30.0, help="Burst window (default: 30)")
    parser.add_argument("--burst-period-ms", type=positive_float, default=100.0,
                        help="Period between burst chunk starts (default: 100)")
    parser.add_argument("--burst-chunk-ms", type=positive_float, default=15.0,
                        help="Calibration target for one burst chunk at calibration speed (default: 15)")
    parser.add_argument("--work-seconds", type=positive_float, default=5.0,
                        help="Calibration target for st/mt work per worker at calibration speed (default: 5)")
    parser.add_argument("--work-units", type=positive_int, help="Fixed st/mt work units per worker (skips calibration)")
    parser.add_argument("--burst-units", type=positive_int, help="Fixed work units per burst chunk (skips calibration)")
    parser.add_argument("--cooldown", type=non_negative_float, default=15.0,
                        help="Fixed pause before each workload in seconds (default: 15)")
    parser.add_argument("--cool-margin", type=float, default=3.0,
                        help="Also wait until Tctl <= baseline + margin C; negative disables (default: 3)")
    parser.add_argument("--cool-target", type=positive_float, default=None,
                        help="Explicit Tctl cooldown ceiling in C, overriding dynamic baseline + margin")
    parser.add_argument("--cool-max-wait", type=non_negative_float, default=60.0,
                        help="Upper bound for the temperature wait in seconds (default: 60)")
    parser.add_argument("--sample-interval", type=positive_float, default=1.0,
                        help="Telemetry sampling interval in seconds (default: 1.0)")
    parser.add_argument("--work-timeout", type=positive_float, default=900.0,
                        help="Timeout for one st/mt run in seconds (default: 900)")
    parser.add_argument("--service", default=DEFAULT_SERVICE, help=f"Tuner unit name (default: {DEFAULT_SERVICE})")
    parser.add_argument("--out", default=None,
                        help="Path to the JSON results file (default: <YYYYMMDD-HHMMSS>-<hostname>-<purpose>.json)")
    parser.add_argument("--plan", action="store_true", help="Print the run plan and estimate, then exit")
    args = parser.parse_args()
    if (args.work_units is None) != (args.burst_units is None):
        parser.error("--work-units and --burst-units must be given together")
    if args.out is None:
        args.out = default_out_filename(args, stamp)
    return args


def preflight(args, sensors):
    """Validate prerequisites; return a list of fatal errors."""
    errors = []
    if args.mode in ("ab", "sweep"):
        if os.geteuid() != 0:
            errors.append(f"'{args.mode}' mode requires root (sysfs/service control and RAPL access).")
        if run(["powerprofilesctl", "version"])[0] == 127:
            errors.append("powerprofilesctl not found.")
        elif get_profile() is None:
            errors.append("Cannot query the active profile from power-profiles-daemon.")
        if args.mode == "ab" and not service_is_loaded(args.service):
            errors.append(f"systemd unit '{args.service}' is not installed/loaded.")
    if not sensors.rapl_ok:
        log("Warning: RAPL energy counter unreadable; energy metrics will be missing (run as root).")
    if not sensors.k10temp:
        log("Warning: k10temp not found; temperature-based cooldown disabled.")
    return errors


def write_results(path, result):
    """Write JSON results and hand ownership back to the invoking sudo user."""
    with open(path, "w") as f:
        json.dump(result, f, indent=2)
        f.write("\n")
    uid, gid = os.environ.get("SUDO_UID"), os.environ.get("SUDO_GID")
    if os.geteuid() == 0 and uid and gid:
        try:
            os.chown(path, int(uid), int(gid))
        except OSError:
            pass
    log(f"Results written to {path}")


def _raise_interrupt(signum, frame):
    raise KeyboardInterrupt


def main():
    args = parse_args()
    sensors = Sensors()
    try:
        sweep_specs = build_sweep_specs(args, sensors) if args.mode == "sweep" else None
    except ValueError as e:
        log(f"ERROR: {e}")
        return 2

    plan = build_plan(args, sweep_specs)
    if args.mode == "current":
        conditions = ["current"]
    elif args.mode == "sweep":
        conditions = [label for label, _, _ in sweep_specs]
        sweep_map = {label: (cap_spec, gpu_dpm) for label, cap_spec, gpu_dpm in sweep_specs}
    else:
        conditions = ["off", "on"]
        sweep_map = {}

    log(f"Mode: {args.mode} | cells: {len(plan)} | workloads: {','.join(args.workloads)} | "
        f"rough estimate: {estimate_seconds(args, len(plan)) / 60:.0f} min")
    if args.plan:
        for rep, profile, cond in plan:
            print(f"  rep={rep + 1} profile={profile or 'current'} condition={cond}")
        return 0

    errors = preflight(args, sensors)
    if errors:
        for err in errors:
            log(f"ERROR: {err}")
        return 2

    signal.signal(signal.SIGTERM, _raise_interrupt)
    if hasattr(signal, "SIGHUP"):
        signal.signal(signal.SIGHUP, _raise_interrupt)
    ab = args.mode == "ab"
    sweep = args.mode == "sweep"
    needs_restore = ab or sweep
    orig_profile = get_profile() if needs_restore else None
    service_loaded = service_is_loaded(args.service) if needs_restore else False
    orig_service = service_is_active(args.service) if service_loaded else False

    records = []
    cells_meta = []
    result = {
        "meta": {
            "timestamp": datetime.datetime.now().astimezone().isoformat(),
            "hostname": socket.gethostname(),
            "kernel": os.uname().release,
            "ppd_version": run(["powerprofilesctl", "version"])[1],
            "amd_pstate_status": read_text("/sys/devices/system/cpu/amd_pstate/status"),
            "cpu_count": os.cpu_count(),
            "ac_online": ac_online(),
            "config_sha256": sha256_file(CONF_PATH),
            "rapl_available": sensors.rapl_ok,
            "gpu_power_sensors": sensors.gpu_power,
            "k10temp": sensors.k10temp,
            "original_profile": orig_profile,
            "original_service_active": orig_service if service_loaded else None,
            "args": vars(args),
        },
    }
    rc = 0

    try:
        if sweep and service_loaded and orig_service:
            log(f"Stopping {args.service} during sweep...")
            set_service_state(args.service, False)

        if sensors.k10temp and args.cool_target is None and args.cool_margin >= 0 and args.cooldown > 0:
            log("Waiting briefly for initial thermal settle before baseline...")
            initial_thermal_settle(sensors, args.cool_max_wait)
        baseline = measure_baseline_temp(sensors)
        tracker = ThermalTracker(baseline)
        target_label = args.cool_target if args.cool_target is not None else (
            baseline + args.cool_margin if baseline is not None and args.cool_margin >= 0 else None
        )
        log(f"Baseline Tctl: {fmt(baseline, '.1f')} C | cooldown target: {fmt(target_label, '.1f')} C")

        if args.work_units is not None:
            work_units, burst_units, rate = args.work_units, args.burst_units, None
        else:
            if needs_restore:
                set_profile("performance")
                wait_settled(sensors)
            rate, work_units, burst_units = calibrate(args)
            log(f"Calibration: {rate:.1f} units/s -> reuse with "
                f"--work-units {work_units} --burst-units {burst_units}")
        result["calibration"] = {"rate_units_per_s": rate, "work_units": work_units, "burst_units": burst_units}

        for idx, (rep, profile, cond) in enumerate(plan, 1):
            if ab:
                log(f"[{idx}/{len(plan)}] rep={rep + 1} profile={profile} tuner={cond.upper()}")
                set_service_state(args.service, cond == "on")
                reselect_profile(profile)
            elif sweep:
                cap_spec, gpu_dpm = sweep_map[cond]
                log(f"[{idx}/{len(plan)}] rep={rep + 1} profile={profile} point={cond}")
                apply_sweep_point(sensors, profile, cap_spec, gpu_dpm)
            else:
                log(f"[{idx}/{len(plan)}] rep={rep + 1} (current state)")
            state, settled = wait_settled(sensors)
            actual_profile = profile or state.get("profile") or "unknown"
            cells_meta.append({"rep": rep, "profile": actual_profile, "condition": cond,
                               "state": state, "settled": settled})

            for wl in args.workloads:
                if sweep and profile == "performance" and args.cooldown > 0:
                    # Drop to power-saver with boost off during cooldown so governor=performance
                    # does not hold high clocks/voltages while waiting for Tctl to settle.
                    set_profile("power-saver")
                    _set_cpu_boost(sensors, False)
                    waited_s = cooldown(sensors, args.cooldown, tracker,
                                        args.cool_target, args.cool_margin, args.cool_max_wait)
                    apply_sweep_point(sensors, profile, cap_spec, gpu_dpm)
                    state, _ = wait_settled(sensors)
                else:
                    waited_s = cooldown(sensors, args.cooldown, tracker,
                                        args.cool_target, args.cool_margin, args.cool_max_wait)
                rec = run_workload(wl, sensors, args, work_units, burst_units)
                if wl == "idle":
                    tracker.update(rec.get("temp_start_c"))
                    tracker.update(rec.get("temp_max_c"))
                rec.update({
                    "rep": rep,
                    "profile": actual_profile,
                    "condition": cond,
                    "workload": wl,
                    "cooldown_s": waited_s,
                    "ac_online": ac_online(),
                    "state_before": state,
                })
                rec["state_after"] = snapshot_state(sensors)
                records.append(rec)
                log(f"    {describe(rec)}")
    except KeyboardInterrupt:
        log("Interrupted; restoring state and writing partial results...")
        rc = 130
    except (RuntimeError, OSError, subprocess.SubprocessError, ValueError) as e:
        log(f"ERROR: {e}; restoring state and writing partial results...")
        rc = 1
    finally:
        kill_all_workers()
        if sweep:
            restore_hardware_after_sweep(sensors)
        if needs_restore:
            if service_loaded:
                try:
                    set_service_state(args.service, bool(orig_service))
                except RuntimeError as e:
                    log(f"WARNING: failed to restore {args.service} state: {e}")
            if orig_profile:
                try:
                    if sweep:
                        reselect_profile(orig_profile)
                    else:
                        set_profile(orig_profile)
                except RuntimeError as e:
                    log(f"WARNING: failed to restore profile '{orig_profile}': {e}")
            log(f"Restored service active={bool(orig_service)} and profile={orig_profile}")

        rows = summarize(records, conditions)
        warnings = sanity_warnings(records, cells_meta)
        result.update({"cells": cells_meta, "runs": records, "summary": rows, "warnings": warnings})
        if sweep:
            print_sweep_summary(records, conditions)
        else:
            print_summary(rows, conditions)
        for warning in warnings:
            log(f"WARNING: {warning}")
        write_results(args.out, result)

    return rc


if __name__ == "__main__":
    sys.exit(main())
