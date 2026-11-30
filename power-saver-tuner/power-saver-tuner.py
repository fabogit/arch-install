#!/usr/bin/env python3
"""Unified AMD CPU and GPU power tuning daemon for power-profiles-daemon.

Monitors org.freedesktop.UPower.PowerProfiles over system D-Bus (and supports
one-shot --apply / --reapply invocations) to enforce per-profile CPU boost,
frequency caps, amd-pstate-epp governor alignment, and AMDGPU DPM levels using
either /etc/power-saver-tuner.conf or dynamic zero-config ACPI CPPC autotuning.
"""
import argparse
import glob
import os
import re
import signal
import subprocess
import sys
import time

# Default paths and sysfs patterns
CONF_PATH = "/etc/power-saver-tuner.conf"
BOOST_PATH = "/sys/devices/system/cpu/cpufreq/boost"
CPU_FREQ_GLOB = "/sys/devices/system/cpu/cpu[0-9]*/cpufreq"
DRM_CARD_GLOB = "/sys/class/drm/card[0-9]*/device"

VALID_PROFILES = ("power-saver", "balanced", "performance")
VALID_GPU_PERF_LEVELS = ("auto", "low", "high", "manual", "none")

_missing_config_logged = set()


def log(msg):
    """Write a prefixed status message to stdout immediately."""
    print(f"[power-saver-tuner] {msg}", flush=True)


def load_config(config_path):
    """Load configuration from disk, falling back to zero-config autotuning defaults."""
    config = {
        "disable_boost_power_saver": "yes",
        "disable_boost_balanced": "yes",
        "disable_boost_performance": "no",

        "limit_freq_power_saver": "auto",
        "limit_freq_balanced": "auto",
        "limit_freq_performance": "none",

        "gpu_perf_level_power_saver": "low",
        "gpu_perf_level_balanced": "auto",
        "gpu_perf_level_performance": "auto",

        "gpu_sclk_limit_power_saver": "none",
        "gpu_sclk_limit_balanced": "none",
        "gpu_sclk_limit_performance": "none",

        "gpu_mclk_limit_power_saver": "none",
        "gpu_mclk_limit_balanced": "none",
        "gpu_mclk_limit_performance": "none",

        "gpu_device_filter": "all",
    }

    if os.path.exists(config_path):
        _missing_config_logged.discard(config_path)
        try:
            with open(config_path, "r") as f:
                for line in f:
                    if "#" in line:
                        line = line.split("#", 1)[0]
                    line = line.strip()
                    if not line:
                        continue
                    if "=" not in line:
                        log(f"Warning: malformed line in {config_path} (ignored): {line}")
                        continue
                    k, v = line.split("=", 1)
                    k = k.strip().lower()
                    v = v.strip().strip('"').strip("'").lower()
                    if k in config:
                        config[k] = v
                    else:
                        log(f"Warning: unknown config key '{k}' in {config_path} (ignored).")
        except Exception as e:
            log(f"Error reading config {config_path}: {e}")
    elif config_path not in _missing_config_logged:
        log(f"No config file found at {config_path}. Using dynamic autotuning defaults.")
        _missing_config_logged.add(config_path)

    return config


def read_int_file(path):
    """Read an integer value from a sysfs file, returning None on failure."""
    try:
        with open(path, "r") as f:
            return int(f.read().strip())
    except Exception:
        return None


def write_file(path, value):
    """Write a string/numeric value to a sysfs file."""
    try:
        with open(path, "w") as f:
            f.write(str(value) + "\n")
        return True
    except Exception as e:
        log(f"Error writing {value} to {path}: {e}")
    return False


def _cpu_index(cpu_dir):
    """Extract numeric CPU ID from a cpufreq sysfs path for natural sorting."""
    cpu_name = os.path.basename(os.path.dirname(cpu_dir))
    return int(cpu_name[3:])


def get_cpu_dirs():
    """Return per-CPU cpufreq sysfs directories sorted numerically."""
    return sorted(glob.glob(CPU_FREQ_GLOB), key=_cpu_index)


def get_lowest_nonlinear_freq(cpu_dir):
    """Return amd_pstate_lowest_nonlinear_freq in kHz, or None if unavailable."""
    return read_int_file(os.path.join(cpu_dir, "amd_pstate_lowest_nonlinear_freq"))


def get_min_freq(cpu_dir):
    """Return hardware cpuinfo_min_freq in kHz, or None if unavailable."""
    return read_int_file(os.path.join(cpu_dir, "cpuinfo_min_freq"))


def get_max_freq(cpu_dir):
    """Return hardware cpuinfo_max_freq in kHz, or None if unavailable."""
    return read_int_file(os.path.join(cpu_dir, "cpuinfo_max_freq"))


def _resolve_nominal_freq(cpu_dir):
    """Resolve base nominal frequency in kHz and return (freq_khz, source_label)."""
    # 1. Query ACPI CPPC nominal_freq (reported in MHz by AMD CPPC, convert to kHz)
    cppc_path = os.path.join(os.path.dirname(cpu_dir), "acpi_cppc", "nominal_freq")
    mhz = read_int_file(cppc_path)
    if mhz is not None and mhz > 0:
        return mhz * 1000, "acpi_cppc/nominal_freq"

    # 2. Query cpufreq base_frequency (in kHz)
    val = read_int_file(os.path.join(cpu_dir, "base_frequency"))
    if val is not None and val > 0:
        return val, "base_frequency"

    # 3. Fallback: 70% of max hardware frequency
    max_f = get_max_freq(cpu_dir)
    if max_f is not None:
        return int(max_f * 0.70), "70% of cpuinfo_max_freq fallback"

    return None, "unavailable"


def get_nominal_freq(cpu_dir):
    """Return resolved nominal base frequency in kHz, or None if unavailable."""
    freq, _ = _resolve_nominal_freq(cpu_dir)
    return freq


def clamp_freq(target_freq, cpu_dir):
    """Clamp target frequency within [cpuinfo_min_freq, cpuinfo_max_freq] bounds."""
    clamped = target_freq
    min_f = get_min_freq(cpu_dir)
    max_f = get_max_freq(cpu_dir)
    if min_f is not None and clamped < min_f:
        clamped = min_f
    if max_f is not None and clamped > max_f:
        clamped = max_f
    return clamped, clamped != target_freq


def ensure_epp_governors(profile=None):
    """Ensure amd-pstate-epp uses 'powersave' on power-saver/balanced so PPD can drive EPP.

    On power-profiles-daemon 0.30+, PPD manages the 'performance' governor and EPP cleanly;
    leaving 'performance' untouched avoids inadvertently resetting its EPP state.
    """
    if profile == "performance":
        return

    for cpu_dir in get_cpu_dirs():
        driver_path = os.path.join(cpu_dir, "scaling_driver")
        try:
            with open(driver_path, "r") as f:
                driver = f.read().strip()
        except Exception:
            continue

        if driver != "amd-pstate-epp":
            continue

        gov_path = os.path.join(cpu_dir, "scaling_governor")
        avail_path = os.path.join(cpu_dir, "scaling_available_governors")
        try:
            with open(avail_path, "r") as f:
                avail = f.read().strip().split()
            if "powersave" not in avail:
                continue
            with open(gov_path, "r") as f:
                current_gov = f.read().strip()
            if current_gov != "powersave":
                write_file(gov_path, "powersave")
        except Exception:
            pass


def set_cpu_boost(enabled):
    """Enable or disable CPU boost, preferring per-policy controls to avoid PPD EINVAL."""
    cpu_dirs = get_cpu_dirs()
    policy_boost_paths = [
        os.path.join(d, "boost") for d in cpu_dirs if os.path.exists(os.path.join(d, "boost"))
    ]
    target_val = 1 if enabled else 0

    if policy_boost_paths:
        # Keep global boost path enabled at 1 so power-profiles-daemon profile switches do not fail.
        if os.path.exists(BOOST_PATH):
            write_file(BOOST_PATH, 1)
        count = sum(1 for p in policy_boost_paths if write_file(p, target_val))
        log(f"Boost {'enabled' if enabled else 'disabled'} on {count} CPU policies.")
    elif os.path.exists(BOOST_PATH):
        if write_file(BOOST_PATH, target_val):
            log(f"Global CPU boost {'enabled' if enabled else 'disabled'} via {BOOST_PATH}.")
    else:
        log("CPU boost control not available in sysfs; skipping.")


def is_amdgpu_device(card_dir):
    """Return True if the DRM device directory is bound to the amdgpu kernel driver."""
    uevent_path = os.path.join(card_dir, "uevent")
    try:
        with open(uevent_path, "r") as f:
            for line in f:
                if line.strip() == "DRIVER=amdgpu":
                    return True
    except Exception:
        pass

    driver_link = os.path.join(card_dir, "driver")
    if os.path.islink(driver_link):
        try:
            if os.path.basename(os.path.realpath(driver_link)) == "amdgpu":
                return True
        except Exception:
            pass

    return False


def get_amdgpu_card_dirs():
    """Discover DRM card device directories bound to the amdgpu driver."""
    cards = []
    for card_dir in sorted(glob.glob(DRM_CARD_GLOB)):
        card_name = os.path.basename(os.path.dirname(card_dir))
        if "-" in card_name:
            continue
        if is_amdgpu_device(card_dir):
            cards.append((card_name, card_dir))
    return cards


def _resolve_target_freq(limit_val, conf_profile_name, limit_key, cpu_dir, notes):
    """Resolve target CPU scaling_max_freq in kHz for one policy directory."""
    if limit_val == "auto":
        if conf_profile_name == "power_saver":
            freq = get_lowest_nonlinear_freq(cpu_dir)
            if freq is not None:
                return freq
            max_f = get_max_freq(cpu_dir)
            if max_f is not None:
                notes.add("amd_pstate_lowest_nonlinear_freq unavailable; falling back to 50% of cpuinfo_max_freq.")
                return max_f // 2
            notes.add("amd_pstate_lowest_nonlinear_freq and cpuinfo_max_freq unavailable; skipping cap.")
            return None
        if conf_profile_name == "balanced":
            freq, source = _resolve_nominal_freq(cpu_dir)
            if source not in ("acpi_cppc/nominal_freq", "base_frequency"):
                notes.add(f"Balanced autotuning nominal frequency source: {source}.")
            return freq
        return get_max_freq(cpu_dir)

    if limit_val == "base":
        freq, source = _resolve_nominal_freq(cpu_dir)
        if source not in ("acpi_cppc/nominal_freq", "base_frequency"):
            notes.add(f"Base limit nominal frequency source: {source}.")
        return freq

    if limit_val.startswith("ratio:"):
        try:
            ratio = float(limit_val.split(":", 1)[1])
            if not (0.0 < ratio <= 1.0):
                raise ValueError("ratio out of (0, 1] range")
            max_f = get_max_freq(cpu_dir)
            return int(max_f * ratio) if max_f is not None else None
        except ValueError:
            notes.add(f"Invalid ratio specification '{limit_val}'. Using hardware max.")
            return get_max_freq(cpu_dir)

    if limit_val == "min":
        freq = get_min_freq(cpu_dir)
        if freq is None:
            notes.add("cpuinfo_min_freq unavailable; skipping scaling_max_freq write.")
        return freq

    if limit_val == "none":
        return get_max_freq(cpu_dir)

    try:
        val = int(limit_val)
        if val <= 0:
            raise ValueError("frequency must be positive")
        return val
    except ValueError:
        notes.add(f"Invalid {limit_key} in config: '{limit_val}'. Using hardware max.")
        return get_max_freq(cpu_dir)


def _apply_gpu_settings(config, conf_profile_name):
    """Apply AMDGPU DPM performance level and optional clock masks per matching card."""
    gpu_perf_key = f"gpu_perf_level_{conf_profile_name}"
    gpu_perf_val = config.get(gpu_perf_key, "none")
    if gpu_perf_val not in VALID_GPU_PERF_LEVELS:
        log(f"Warning: invalid {gpu_perf_key} '{gpu_perf_val}' (ignored).")
        gpu_perf_val = "none"

    sclk_limit = config.get(f"gpu_sclk_limit_{conf_profile_name}", "none")
    mclk_limit = config.get(f"gpu_mclk_limit_{conf_profile_name}", "none")
    gpu_filter = config.get("gpu_device_filter", "all")

    for card_name, card_dir in get_amdgpu_card_dirs():
        if gpu_filter != "all" and card_name.lower() != gpu_filter:
            log(f"Skipping GPU settings for {card_name} (filtered out by config)")
            continue

        perf_level_path = os.path.join(card_dir, "power_dpm_force_performance_level")
        sclk_path = os.path.join(card_dir, "pp_dpm_sclk")
        mclk_path = os.path.join(card_dir, "pp_dpm_mclk")

        if gpu_perf_val != "none":
            if os.path.exists(perf_level_path):
                if write_file(perf_level_path, gpu_perf_val):
                    log(f"Set GPU performance level to '{gpu_perf_val}' for {card_name}")
            else:
                log(f"Warning: {perf_level_path} unavailable for {card_name}; skipping performance level.")

        if sclk_limit != "none" or mclk_limit != "none":
            has_perf_level = os.path.exists(perf_level_path)
            sclk_ready = sclk_limit != "none" and os.path.exists(sclk_path)
            mclk_ready = mclk_limit != "none" and os.path.exists(mclk_path)

            if sclk_limit != "none" and not sclk_ready:
                log(f"Warning: {sclk_path} unavailable for {card_name}; skipping sclk limit.")
            if mclk_limit != "none" and not mclk_ready:
                log(f"Warning: {mclk_path} unavailable for {card_name}; skipping mclk limit.")

            if not has_perf_level or not (sclk_ready or mclk_ready):
                if not has_perf_level:
                    log(f"Warning: {perf_level_path} unavailable for {card_name}; skipping manual clock limits.")
                continue

            if write_file(perf_level_path, "manual"):
                applied_any = False
                if sclk_ready and write_file(sclk_path, sclk_limit):
                    applied_any = True
                    log(f"Limited GPU core clock states to '{sclk_limit}' for {card_name}")
                if mclk_ready and write_file(mclk_path, mclk_limit):
                    applied_any = True
                    log(f"Limited GPU memory clock states to '{mclk_limit}' for {card_name}")

                if not applied_any:
                    revert_level = gpu_perf_val if gpu_perf_val not in ("none", "manual") else "auto"
                    log(
                        f"Warning: failed to apply manual GPU clock limits on {card_name}; "
                        f"reverting performance level to '{revert_level}'."
                    )
                    write_file(perf_level_path, revert_level)


def apply_profile_settings(profile, config_path):
    """Apply CPU and GPU power tuning settings for the specified power-profiles-daemon profile."""
    if profile not in VALID_PROFILES:
        log(f"Warning: ignoring unsupported profile '{profile}'.")
        return

    config = load_config(config_path)
    log(f"Applying settings for profile: {profile}...")
    conf_profile_name = profile.replace("-", "_")

    # 1. Align CPU governor for amd-pstate-epp
    ensure_epp_governors(profile)

    # 2. Handle CPU Boost per profile
    boost_key = f"disable_boost_{conf_profile_name}"
    disable_boost_val = config.get(boost_key, "no") in ("yes", "true", "1")
    set_cpu_boost(not disable_boost_val)

    # 3. CPU Frequency Limit (applied dynamically per core)
    limit_key = f"limit_freq_{conf_profile_name}"
    limit_val = config.get(limit_key, "none")

    notes = set()
    clamped_any = False
    count = 0
    for cpu_dir in get_cpu_dirs():
        target_freq = _resolve_target_freq(limit_val, conf_profile_name, limit_key, cpu_dir, notes)
        if target_freq is not None:
            target_freq, was_clamped = clamp_freq(target_freq, cpu_dir)
            if was_clamped:
                clamped_any = True
            cur_min = read_int_file(os.path.join(cpu_dir, "scaling_min_freq"))
            if cur_min is not None and target_freq < cur_min:
                if write_file(os.path.join(cpu_dir, "scaling_min_freq"), target_freq):
                    notes.add("Lowered scaling_min_freq to match target frequency below current floor.")
            if write_file(os.path.join(cpu_dir, "scaling_max_freq"), target_freq):
                count += 1

    for note in sorted(notes):
        log(note)
    if clamped_any:
        log("Clamped target CPU frequency to hardware [cpuinfo_min_freq, cpuinfo_max_freq] bounds.")
    log(f"Configured CPU scaling_max_freq on {count} CPUs (Limit mode: {limit_val}).")

    # 4. GPU Performance Level & State Settings
    _apply_gpu_settings(config, conf_profile_name)


def restore_all_defaults(config_path):
    """Restore CPU boost, max frequencies, EPP governor, and AMDGPU DPM level to defaults."""
    log("Restoring all hardware settings to defaults...")
    config = load_config(config_path)
    gpu_filter = config.get("gpu_device_filter", "all")

    set_cpu_boost(True)

    for cpu_dir in get_cpu_dirs():
        max_val = get_max_freq(cpu_dir)
        if max_val is not None:
            write_file(os.path.join(cpu_dir, "scaling_max_freq"), max_val)

    ensure_epp_governors()

    for card_name, card_dir in get_amdgpu_card_dirs():
        if gpu_filter != "all" and card_name.lower() != gpu_filter:
            continue
        perf_level_path = os.path.join(card_dir, "power_dpm_force_performance_level")
        if os.path.exists(perf_level_path):
            write_file(perf_level_path, "auto")


def get_current_profile():
    """Query power-profiles-daemon over DBus for the currently active profile."""
    try:
        res = subprocess.run(
            ["busctl", "get-property", "org.freedesktop.UPower.PowerProfiles",
             "/org/freedesktop/UPower/PowerProfiles", "org.freedesktop.UPower.PowerProfiles", "ActiveProfile"],
            capture_output=True, text=True, check=True
        )
        match = re.search(r'"([^"]+)"', res.stdout)
        if match:
            return match.group(1)
    except Exception as e:
        log(f"Error querying active profile: {e}")
    return None


def reapply_current_profile(config_path, delay=0.0, retries=5, retry_delay=1.0):
    """Query the active power profile with bounded retries and reapply its settings."""
    if delay > 0:
        log(f"Waiting {delay:.1f}s before reapplying active profile...")
        time.sleep(delay)

    for attempt in range(1, retries + 1):
        profile = get_current_profile()
        if profile:
            apply_profile_settings(profile, config_path)
            return True
        if attempt < retries:
            log(f"Active profile unavailable (attempt {attempt}/{retries}); retrying in {retry_delay:.1f}s...")
            time.sleep(retry_delay)

    log("Failed to determine active power profile for reapply.")
    return False


def run_daemon(config_path):
    """Monitor power-profiles-daemon DBus property changes and apply matching hardware limits."""
    log("Starting power-saver-tuner in daemon mode...")

    if not reapply_current_profile(config_path, delay=0.0, retries=3, retry_delay=1.0):
        log("No active profile detected on start; restoring defaults.")
        restore_all_defaults(config_path)

    cmd = [
        "gdbus", "monitor", "--system",
        "--dest", "org.freedesktop.UPower.PowerProfiles",
        "--object-path", "/org/freedesktop/UPower/PowerProfiles",
    ]

    state = {"proc": None, "stopping": False}

    def terminate_monitor():
        proc = state["proc"]
        if proc is None:
            return
        state["proc"] = None
        try:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
            else:
                proc.wait()
        except Exception as e:
            log(f"Error terminating monitor process: {e}")
        finally:
            for stream in (proc.stdout, proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except Exception:
                        pass

    def cleanup(signum, frame):
        if state["stopping"]:
            return
        state["stopping"] = True
        log(f"Received signal {signum}. Stopping and restoring defaults...")
        terminate_monitor()
        restore_all_defaults(config_path)
        sys.exit(0)

    signal.signal(signal.SIGTERM, cleanup)
    signal.signal(signal.SIGINT, cleanup)

    needs_reapply = False

    while not state["stopping"]:
        try:
            log("Spawning gdbus monitor process...")
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
            state["proc"] = proc

            if needs_reapply:
                log("DBus monitor reconnected. Reapplying active profile...")
                if reapply_current_profile(config_path, delay=0.0, retries=3, retry_delay=1.0):
                    needs_reapply = False

            while not state["stopping"]:
                line = proc.stdout.readline()
                if not line:
                    break
                if "PropertiesChanged" in line and "ActiveProfile" in line:
                    match = re.search(r"'ActiveProfile':\s*<'([^']+)'>", line)
                    if match:
                        apply_profile_settings(match.group(1), config_path)

            if state["stopping"]:
                break

            stderr_out = proc.stderr.read().strip() if proc.stderr else ""
            log(f"gdbus monitor disconnected. Exit code: {proc.poll()}. Error: {stderr_out}")
            terminate_monitor()
        except SystemExit:
            raise
        except Exception as e:
            if state["stopping"]:
                break
            log(f"Monitor connection error: {e}")
            terminate_monitor()

        if state["stopping"]:
            break

        log("DBus channel lost. Restoring defaults and retrying monitor in 5 seconds...")
        restore_all_defaults(config_path)
        needs_reapply = True
        time.sleep(5)


def main():
    """Parse CLI arguments and run one-shot apply/reapply or the D-Bus daemon."""
    parser = argparse.ArgumentParser(description="Power Saver Tuner for AMD systems")
    parser.add_argument("--config", default=CONF_PATH, help="Path to config file")
    parser.add_argument(
        "--delay",
        type=float,
        default=0.0,
        help="Optional delay in seconds before reapplying profile (used with --reapply)",
    )

    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument(
        "--apply",
        choices=VALID_PROFILES,
        help="Apply profile settings once and exit",
    )
    mode_group.add_argument(
        "--reapply",
        action="store_true",
        help="Query the active power profile and reapply its settings once, then exit",
    )
    mode_group.add_argument(
        "--daemon",
        action="store_true",
        help="Run in daemon mode monitoring DBus (default)",
    )

    args = parser.parse_args()

    if not (0.0 <= args.delay < float("inf")):
        parser.error("--delay must be >= 0")

    if args.apply:
        apply_profile_settings(args.apply, args.config)
        sys.exit(0)

    if args.reapply:
        ok = reapply_current_profile(args.config, delay=args.delay)
        sys.exit(0 if ok else 1)

    run_daemon(args.config)


if __name__ == "__main__":
    main()
