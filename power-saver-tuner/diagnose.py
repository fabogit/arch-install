#!/usr/bin/env python3
"""Standalone hardware and power telemetry collector for AMD Linux systems.

Collects static CPU/CPPC/AMDGPU sysfs capabilities, systemd/PPD service state,
and live idle/load frequency, temperature, and RAPL power measurements.
"""
import argparse
import datetime
import glob
import hashlib
import os
import re
import socket
import subprocess
import sys
import time

CPU_FREQ_GLOB = "/sys/devices/system/cpu/cpu[0-9]*/cpufreq"
DRM_CARD_GLOB = "/sys/class/drm/card[0-9]*/device"
GLOBAL_BOOST_PATH = "/sys/devices/system/cpu/cpufreq/boost"
RAPL_ENERGY_PATH = "/sys/class/powercap/intel-rapl:0/energy_uj"
RAPL_MAX_RANGE_PATH = "/sys/class/powercap/intel-rapl:0/max_energy_range_uj"
CONF_PATH = "/etc/power-saver-tuner.conf"
DAEMON_PATH = "/usr/local/bin/power-saver-tuner.py"
PROFILES = ("power-saver", "balanced", "performance")

_LOAD_WORKER_CODE = (
    "x = 1.0001\n"
    "while True:\n"
    "    x = (x * 1.00001) % 1000.0\n"
)


def read_text(path):
    """Read and strip a text file, returning a tagged error string on failure."""
    try:
        with open(path, "r") as f:
            return f.read().strip()
    except PermissionError:
        return "<ERR:PermissionDenied>"
    except FileNotFoundError:
        return "<ERR:NotFound>"
    except Exception as e:
        return f"<ERR:{type(e).__name__}>"


def read_int(path):
    """Read an integer from sysfs, returning (value, None) or (None, error_tag)."""
    val = read_text(path)
    if val.startswith("<ERR:"):
        return None, val
    try:
        return int(val), None
    except ValueError:
        return None, f"<ERR:InvalidInt:{val}>"


def run_cmd(cmd):
    """Run a command and return stripped combined output or an error tag."""
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
        out = (res.stdout or "") + (res.stderr or "")
        return out.strip()
    except FileNotFoundError:
        return f"<ERR:CommandNotFound:{cmd[0]}>"
    except Exception as e:
        return f"<ERR:{type(e).__name__}>"


def _cpu_index(cpu_dir):
    """Extract numeric CPU index from a cpufreq directory path."""
    cpu_name = os.path.basename(os.path.dirname(cpu_dir))
    return int(cpu_name[3:])


def get_cpu_dirs():
    """Return numerically sorted cpufreq policy directories."""
    return sorted(glob.glob(CPU_FREQ_GLOB), key=_cpu_index)


def is_amdgpu_device(card_dir):
    """Return True if a DRM device directory is bound to amdgpu."""
    uevent = read_text(os.path.join(card_dir, "uevent"))
    if not uevent.startswith("<ERR:"):
        for line in uevent.splitlines():
            if line.strip() == "DRIVER=amdgpu":
                return True

    driver_link = os.path.join(card_dir, "driver")
    if os.path.islink(driver_link):
        try:
            if os.path.basename(os.path.realpath(driver_link)) == "amdgpu":
                return True
        except Exception:
            pass
    return False


def get_drm_cards():
    """Return list of (card_name, card_dir) tuples for DRM card devices."""
    cards = []
    for card_dir in sorted(glob.glob(DRM_CARD_GLOB)):
        card_name = os.path.basename(os.path.dirname(card_dir))
        if "-" in card_name:
            continue
        cards.append((card_name, card_dir))
    return cards


def sha256_file(path):
    """Compute SHA-256 hex digest of a file, or return an error tag."""
    if not os.path.exists(path):
        return "<ERR:NotFound>"
    try:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(65536), b""):
                h.update(chunk)
        return h.hexdigest()
    except Exception as e:
        return f"<ERR:{type(e).__name__}>"


def sample_rapl_watts(window_seconds):
    """Measure average RAPL package power in Watts over window_seconds."""
    e1, err1 = read_int(RAPL_ENERGY_PATH)
    if err1:
        if err1 == "<ERR:PermissionDenied>":
            return "unavailable (requires root/sudo)"
        if err1 == "<ERR:NotFound>":
            return "unavailable (intel-rapl:0 not present)"
        return f"unavailable ({err1})"

    t1 = time.monotonic()
    time.sleep(max(0.2, window_seconds))
    e2, err2 = read_int(RAPL_ENERGY_PATH)
    t2 = time.monotonic()

    if err2:
        return f"unavailable ({err2})"

    dt = t2 - t1
    if dt <= 0:
        return "unavailable (zero delta time)"

    delta = e2 - e1
    if delta < 0:
        max_uj, _ = read_int(RAPL_MAX_RANGE_PATH)
        if max_uj and max_uj > 0:
            delta += max_uj
        else:
            return "unavailable (counter wrap without max_energy_range_uj)"

    watts = delta / (dt * 1_000_000.0)
    return f"{watts:.2f} W (over {dt:.2f}s)"


def collect_cur_freqs(cpu_dirs):
    """Return min/avg/max summary of current scaling_cur_freq across CPUs."""
    freqs = []
    for d in cpu_dirs:
        val, _ = read_int(os.path.join(d, "scaling_cur_freq"))
        if val is not None:
            freqs.append(val)
    if not freqs:
        return "unavailable"
    return f"min={min(freqs)} avg={sum(freqs) // len(freqs)} max={max(freqs)} kHz ({len(freqs)} CPUs)"


def collect_gpu_state(emit):
    """Emit AMDGPU DPM performance level and clock states per amdgpu card."""
    amdgpu_cards = [(n, d) for n, d in get_drm_cards() if is_amdgpu_device(d)]
    if not amdgpu_cards:
        emit("AMDGPU devices: none found")
        return

    for card_name, card_dir in amdgpu_cards:
        dpm = read_text(os.path.join(card_dir, "power_dpm_force_performance_level"))
        sclk = read_text(os.path.join(card_dir, "pp_dpm_sclk")).replace("\n", " | ")
        mclk = read_text(os.path.join(card_dir, "pp_dpm_mclk")).replace("\n", " | ")
        emit(f"GPU {card_name}: dpm={dpm}")
        emit(f"  sclk: {sclk}")
        emit(f"  mclk: {mclk}")


def collect_static_snapshot(emit):
    """Capture static OS, CPU/CPPC, DRM, service, and config snapshot."""
    emit("=== STATIC SYSTEM SNAPSHOT ===")
    emit(f"timestamp: {datetime.datetime.now().astimezone().isoformat()}")
    emit(f"hostname: {socket.gethostname()}")
    emit(f"euid: {os.geteuid()}")
    emit(f"uname: {run_cmd(['uname', '-a'])}")
    emit(f"cmdline: {read_text('/proc/cmdline')}")

    lscpu_out = run_cmd(["lscpu"])
    for line in lscpu_out.splitlines():
        if re.search(r"Model name|CPU\(s\)|Core\(s\)|Thread\(s\)|MHz", line, re.IGNORECASE):
            emit(line)

    emit("\n=== SERVICES & POWER-PROFILES-DAEMON ===")
    emit(f"powerprofilesctl version: {run_cmd(['powerprofilesctl', 'version'])}")
    emit(f"power-profiles-daemon.service: {run_cmd(['systemctl', 'is-active', 'power-profiles-daemon.service'])}")
    emit(f"power-saver-tuner.service: {run_cmd(['systemctl', 'is-active', 'power-saver-tuner.service'])}")
    emit(f"power-saver-tuner-resume.service: {run_cmd(['systemctl', 'is-active', 'power-saver-tuner-resume.service'])}")
    emit("powerprofilesctl list:")
    emit(run_cmd(["powerprofilesctl", "list"]))

    emit("\n=== INSTALLED FILES & LOGS ===")
    emit(f"{DAEMON_PATH} sha256: {sha256_file(DAEMON_PATH)}")
    emit(f"{CONF_PATH} contents:\n{read_text(CONF_PATH)}")
    emit("journalctl -u power-saver-tuner.service -n 20:")
    emit(run_cmd(["journalctl", "-u", "power-saver-tuner.service", "-n", "20", "--no-pager"]))

    emit("\n=== CPU0 STATIC HARDWARE & ACPI CPPC ===")
    cpu_dirs = get_cpu_dirs()
    if cpu_dirs:
        cpu0 = cpu_dirs[0]
        for attr in (
            "scaling_driver",
            "scaling_available_governors",
            "cpuinfo_min_freq",
            "cpuinfo_max_freq",
            "amd_pstate_lowest_nonlinear_freq",
            "amd_pstate_max_freq",
            "amd_pstate_highest_perf",
            "base_frequency",
        ):
            emit(f"cpu0/{attr}: {read_text(os.path.join(cpu0, attr))}")
        cppc_dir = os.path.join(os.path.dirname(cpu0), "acpi_cppc")
        for attr in (
            "nominal_freq",
            "lowest_freq",
            "highest_perf",
            "nominal_perf",
            "lowest_nonlinear_perf",
            "lowest_perf",
        ):
            emit(f"cpu0/acpi_cppc/{attr}: {read_text(os.path.join(cppc_dir, attr))}")
    else:
        emit("No cpufreq directories found under /sys/devices/system/cpu/")

    emit("\n=== DRM DEVICES ===")
    cards = get_drm_cards()
    if not cards:
        emit("No DRM card devices found")
    for card_name, card_dir in cards:
        uev = read_text(os.path.join(card_dir, "uevent"))
        info = [l for l in uev.splitlines() if l.startswith(("DRIVER=", "PCI_ID=", "PCI_SLOT_NAME="))]
        emit(f"{card_name}: {info}")


def _run_cpu_load_measurement(emit, cpu_dirs, load_seconds):
    """Run a bounded CPU load window and sample frequencies, RAPL, sensors, and GPU."""
    worker_count = min(os.cpu_count() or 4, 16)
    emit(f"\n--- LOAD ({load_seconds:.1f}s, {worker_count} workers) ---")
    procs = []
    try:
        for _ in range(worker_count):
            procs.append(subprocess.Popen([sys.executable, "-c", _LOAD_WORKER_CODE]))

        ramp = 0.5 if load_seconds >= 1.0 else 0.0
        if ramp > 0:
            time.sleep(ramp)

        remaining = max(0.2, load_seconds - ramp)
        t_sample_start = time.monotonic()
        rapl_load = sample_rapl_watts(remaining)
        elapsed = time.monotonic() - t_sample_start
        if elapsed < remaining:
            time.sleep(remaining - elapsed)
        emit(f"load scaling_cur_freq: {collect_cur_freqs(cpu_dirs)}")
        emit(f"load RAPL package power: {rapl_load}")
        collect_gpu_state(emit)
        emit("load sensors:")
        emit(run_cmd(["sensors"]))
    finally:
        for p in procs:
            try:
                if p.poll() is None:
                    p.terminate()
            except Exception:
                pass
        for p in procs:
            try:
                p.wait(timeout=3)
            except subprocess.TimeoutExpired:
                try:
                    p.kill()
                    p.wait()
                except Exception:
                    pass
            except Exception:
                pass


def measure_profile(emit, label, load_seconds):
    """Measure live policy limits, idle state, and optional load state for current profile."""
    cpu_dirs = get_cpu_dirs()
    emit(f"\n=== PROFILE MEASUREMENT: {label} ===")
    emit(f"powerprofilesctl get: {run_cmd(['powerprofilesctl', 'get'])}")
    emit(f"global_boost: {read_text(GLOBAL_BOOST_PATH)}")

    for attr in (
        "scaling_governor",
        "energy_performance_preference",
        "energy_performance_available_preferences",
        "scaling_min_freq",
        "scaling_max_freq",
        "boost",
    ):
        vals = sorted({read_text(os.path.join(d, attr)) for d in cpu_dirs})
        emit(f"all_cpus {attr}: {vals}")

    emit("\n--- IDLE ---")
    emit(f"idle scaling_cur_freq: {collect_cur_freqs(cpu_dirs)}")
    if os.path.exists(RAPL_ENERGY_PATH):
        emit(f"idle RAPL package power: {sample_rapl_watts(1.0)}")
    else:
        emit("idle RAPL package power: unavailable (intel-rapl:0 not present)")
    collect_gpu_state(emit)
    emit("idle sensors:")
    emit(run_cmd(["sensors"]))

    if load_seconds > 0:
        _run_cpu_load_measurement(emit, cpu_dirs, load_seconds)


def main():
    """Parse CLI arguments, collect diagnostics, and write report to stdout and log file."""
    parser = argparse.ArgumentParser(
        description="Hardware and power telemetry collector for AMD Linux systems"
    )
    parser.add_argument(
        "--out",
        default=f"power-saver-tuner-diag-{socket.gethostname()}.log",
        help="Path to output log file",
    )
    parser.add_argument(
        "--load",
        type=float,
        default=3.0,
        help="CPU load duration in seconds per measured profile (0 to skip load test)",
    )
    parser.add_argument(
        "--test-profiles",
        action="store_true",
        help="Cycle through power-saver, balanced, and performance and restore original profile",
    )
    args = parser.parse_args()

    if not (0.0 <= args.load < float("inf")):
        parser.error("--load must be >= 0")

    lines = []

    def emit(text=""):
        lines.append(text)
        print(text, flush=True)

    try:
        collect_static_snapshot(emit)

        if args.test_profiles:
            orig_res = subprocess.run(
                ["powerprofilesctl", "get"], capture_output=True, text=True, timeout=10
            )
            if orig_res.returncode != 0 or not orig_res.stdout.strip():
                emit(
                    f"\nERROR: Cannot query initial profile for --test-profiles: "
                    f"{orig_res.stderr.strip() or orig_res.stdout.strip()}"
                )
                return 1
            orig_profile = orig_res.stdout.strip()
            emit(f"\nStarting profile sweep (initial profile: {orig_profile})")
            try:
                for prof in PROFILES:
                    sw = subprocess.run(
                        ["powerprofilesctl", "set", prof],
                        capture_output=True,
                        text=True,
                        timeout=10,
                    )
                    if sw.returncode != 0:
                        emit(f"\nERROR switching to {prof}: {sw.stderr.strip() or sw.stdout.strip()}")
                        continue
                    time.sleep(1.5)
                    measure_profile(emit, prof, args.load)
            finally:
                restore = subprocess.run(
                    ["powerprofilesctl", "set", orig_profile],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                if restore.returncode == 0:
                    emit(f"\nRestored original profile: {orig_profile}")
                else:
                    emit(
                        f"\nWARNING: Failed to restore original profile '{orig_profile}': "
                        f"{restore.stderr.strip() or restore.stdout.strip()}"
                    )
        else:
            measure_profile(emit, "current", args.load)
    finally:
        with open(args.out, "w") as f:
            f.write("\n".join(lines) + "\n")
        print(f"\n[diagnose] Report written to {args.out}", flush=True)

    return 0


if __name__ == "__main__":
    sys.exit(main())
