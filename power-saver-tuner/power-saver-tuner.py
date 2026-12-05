#!/usr/bin/env python3
"""Unified AMD CPU and GPU power tuning daemon for power-profiles-daemon.

Monitors org.freedesktop.UPower.PowerProfiles over system D-Bus (and supports
--validate-config, --dry-run, --apply, and --reapply invocations) to enforce
per-profile CPU boost, scaling_max_freq caps, and AMDGPU DPM performance levels
using /etc/power-saver-tuner.conf or dynamic zero-config defaults.
"""
import argparse
from contextlib import contextmanager
from dataclasses import dataclass
from enum import Enum
import fcntl
import glob
import json
import math
import os
import re
import select
import signal
import subprocess
import sys
import time
from typing import Callable

CONF_PATH = "/etc/power-saver-tuner.conf"
SYSFS_ROOT = "/sys"
RUN_LOCK_PATH = "/run/power-saver-tuner/tuner.lock"

VALID_PROFILES = ("power-saver", "balanced", "performance")
PPD_BUS_NAME = "org.freedesktop.UPower.PowerProfiles"
PPD_OBJECT_PATH = "/org/freedesktop/UPower/PowerProfiles"
PPD_INTERFACE = "org.freedesktop.UPower.PowerProfiles"

_PCI_SLOT_RE = re.compile(r"^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f]$")
_GPU_MASK_RE = re.compile(r"^[0-9]+(?:\s+[0-9]+)*$")
_UNIT_FREQ_RE = re.compile(r"^([0-9]+(?:\.[0-9]+)?)\s*(ghz|mhz|khz)$")
_ACTIVE_PROFILE_LINE_RE = re.compile(r"'ActiveProfile':\s*<'([^']+)'>")

_missing_config_logged: set[str] = set()


class ConfigError(ValueError):
    """Raised when configuration parsing or semantic validation fails."""


class FreqLimitMode(Enum):
    AUTO = "auto"
    NONLIN = "nonlin"
    BASE = "base"
    MIN = "min"
    NONE = "none"
    RATIO = "ratio"
    KHZ = "khz"


@dataclass(frozen=True)
class FreqLimit:
    """Parsed per-profile CPU frequency cap specification."""

    mode: FreqLimitMode
    value: float | int | None = None

    def describe(self) -> str:
        if self.mode == FreqLimitMode.RATIO:
            return f"ratio:{self.value}"
        if self.mode == FreqLimitMode.KHZ:
            return f"{self.value}kHz"
        return self.mode.value


class BoostPolicy(Enum):
    ENABLE = "enable"
    DISABLE = "disable"
    KEEP = "keep"


class GpuPerfLevel(Enum):
    AUTO = "auto"
    LOW = "low"
    HIGH = "high"
    MANUAL = "manual"
    NONE = "none"


@dataclass(frozen=True)
class ProfileConfig:
    """Validated CPU and GPU settings for one power-profiles-daemon profile."""

    disable_boost: BoostPolicy
    limit_freq: FreqLimit
    gpu_perf_level: GpuPerfLevel
    gpu_sclk_limit: str | None = None
    gpu_mclk_limit: str | None = None


@dataclass(frozen=True)
class TunerConfig:
    """Complete validated configuration across all three power profiles."""

    profiles: dict[str, ProfileConfig]
    gpu_device_filter: str = "all"
    source: str = "defaults"

    def manages_gpu(self) -> bool:
        """Return True if any profile configures AMDGPU DPM level or clock masks."""
        return any(
            p.gpu_perf_level != GpuPerfLevel.NONE
            or p.gpu_sclk_limit is not None
            or p.gpu_mclk_limit is not None
            for p in self.profiles.values()
        )

    def manages_boost(self) -> bool:
        """Return True if any profile explicitly manages CPU boost."""
        return any(p.disable_boost != BoostPolicy.KEEP for p in self.profiles.values())


@dataclass(frozen=True)
class SysfsPaths:
    """Abstraction over sysfs root for production use and isolated testing."""

    root: str = SYSFS_ROOT

    @property
    def global_boost_path(self) -> str:
        return os.path.join(self.root, "devices", "system", "cpu", "cpufreq", "boost")

    def policy_dirs(self) -> list[str]:
        """Return cpufreq policy directories sorted numerically (preferring policyN)."""
        policy_glob = os.path.join(self.root, "devices", "system", "cpu", "cpufreq", "policy[0-9]*")
        policies = glob.glob(policy_glob)
        if policies:
            return sorted(policies, key=lambda p: int(os.path.basename(p)[6:]))

        cpu_glob = os.path.join(self.root, "devices", "system", "cpu", "cpu[0-9]*", "cpufreq")
        return sorted(glob.glob(cpu_glob), key=lambda p: int(os.path.basename(os.path.dirname(p))[3:]))

    def cpu_acpi_nominal_path(self, cpu_id: int) -> str:
        return os.path.join(
            self.root, "devices", "system", "cpu", f"cpu{cpu_id}", "acpi_cppc", "nominal_freq"
        )

    def drm_amdgpu_cards(self) -> list[tuple[str, str | None, str]]:
        """Return [(card_name, pci_slot, device_dir)] for DRM cards bound to amdgpu."""
        cards = []
        drm_glob = os.path.join(self.root, "class", "drm", "card[0-9]*", "device")
        for card_dir in sorted(glob.glob(drm_glob)):
            card_name = os.path.basename(os.path.dirname(card_dir))
            if "-" in card_name:
                continue
            is_amdgpu, pci_slot = _inspect_drm_device(card_dir)
            if is_amdgpu:
                cards.append((card_name, pci_slot, card_dir))
        return cards


def log(msg: str) -> None:
    """Write a prefixed status message to stdout immediately."""
    print(f"[power-saver-tuner] {msg}", flush=True)


def _read_text(path: str) -> str | None:
    """Read and strip a sysfs text file, returning None on failure."""
    try:
        with open(path, "r") as f:
            return f.read().strip()
    except OSError:
        return None


def _read_int(path: str) -> int | None:
    """Read an integer from a sysfs file, returning None on failure."""
    raw = _read_text(path)
    if raw is None:
        return None
    try:
        return int(raw)
    except ValueError:
        return None


def _inspect_drm_device(card_dir: str) -> tuple[bool, str | None]:
    """Check whether a DRM device is bound to amdgpu and extract its PCI slot."""
    is_amdgpu = False
    pci_slot = None
    uevent = _read_text(os.path.join(card_dir, "uevent"))
    if uevent is not None:
        for line in uevent.splitlines():
            stripped = line.strip()
            if stripped == "DRIVER=amdgpu":
                is_amdgpu = True
            elif stripped.startswith("PCI_SLOT_NAME="):
                pci_slot = stripped.split("=", 1)[1].lower()

    if not is_amdgpu:
        driver_link = os.path.join(card_dir, "driver")
        if os.path.islink(driver_link):
            try:
                if os.path.basename(os.path.realpath(driver_link)) == "amdgpu":
                    is_amdgpu = True
            except OSError:
                pass
    return is_amdgpu, pci_slot


def default_raw_config() -> dict[str, str]:
    """Return default zero-config string mapping before typed parsing."""
    return {
        "disable_boost_power_saver": "keep",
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


def _parse_boost_policy(key: str, raw: str) -> BoostPolicy:
    if raw in ("yes", "true", "1"):
        return BoostPolicy.DISABLE
    if raw in ("no", "false", "0"):
        return BoostPolicy.ENABLE
    if raw in ("auto", "keep", "ppd"):
        return BoostPolicy.KEEP
    raise ConfigError(f"Invalid value '{raw}' for {key} (expected yes/no/true/false/1/0/keep/auto).")


def _parse_freq_limit(key: str, raw: str) -> FreqLimit:
    simple = {
        "auto": FreqLimitMode.AUTO,
        "nonlin": FreqLimitMode.NONLIN,
        "base": FreqLimitMode.BASE,
        "min": FreqLimitMode.MIN,
        "none": FreqLimitMode.NONE,
    }
    if raw in simple:
        return FreqLimit(simple[raw])

    if raw.startswith("ratio:"):
        ratio_str = raw.split(":", 1)[1].strip()
        try:
            ratio = float(ratio_str)
        except ValueError as e:
            raise ConfigError(f"Invalid ratio '{raw}' for {key}.") from e
        if not math.isfinite(ratio) or not (0.0 < ratio <= 1.0):
            raise ConfigError(f"Ratio '{raw}' for {key} must be in (0.0, 1.0].")
        return FreqLimit(FreqLimitMode.RATIO, ratio)

    unit_match = _UNIT_FREQ_RE.fullmatch(raw)
    if unit_match:
        num = float(unit_match.group(1))
        unit = unit_match.group(2)
        if unit == "ghz":
            khz = round(num * 1_000_000)
        elif unit == "mhz":
            khz = round(num * 1_000)
        else:
            if "." in unit_match.group(1):
                raise ConfigError(f"kHz value '{raw}' for {key} must be an integer.")
            khz = int(unit_match.group(1))
        if khz < 100_000:
            raise ConfigError(f"Frequency '{raw}' ({khz} kHz) for {key} is below 100000 kHz.")
        return FreqLimit(FreqLimitMode.KHZ, khz)

    try:
        khz = int(raw)
    except ValueError as e:
        raise ConfigError(
            f"Invalid frequency '{raw}' for {key} (expected auto/nonlin/base/min/none/ratio:<f>/<kHz>/<N>MHz)."
        ) from e
    if khz < 100_000:
        raise ConfigError(
            f"Bare integer '{raw}' for {key} is < 100000 kHz (use kHz like {khz * 1000}, or '{khz}MHz')."
        )
    return FreqLimit(FreqLimitMode.KHZ, khz)


def _parse_gpu_perf_level(key: str, raw: str) -> GpuPerfLevel:
    try:
        return GpuPerfLevel(raw)
    except ValueError as e:
        valid = ", ".join(lv.value for lv in GpuPerfLevel)
        raise ConfigError(f"Invalid value '{raw}' for {key} (expected one of: {valid}).") from e


def _parse_gpu_mask(key: str, raw: str) -> str | None:
    if raw == "none":
        return None
    normalized = " ".join(raw.split())
    if not _GPU_MASK_RE.fullmatch(normalized):
        raise ConfigError(f"Invalid DPM state mask '{raw}' for {key} (expected 'none' or space-separated indices).")
    return normalized


def _parse_gpu_filter(raw: str) -> str:
    if raw == "all" or re.fullmatch(r"card[0-9]+", raw) or _PCI_SLOT_RE.fullmatch(raw):
        return raw
    raise ConfigError(
        f"Invalid gpu_device_filter '{raw}' (expected 'all', 'cardN', or PCI slot like '0000:03:00.0')."
    )


def load_config(config_path: str) -> TunerConfig:
    """Load and validate configuration fail-closed, falling back to defaults if file absent."""
    raw_map = default_raw_config()
    source = "defaults"

    if os.path.exists(config_path):
        _missing_config_logged.discard(config_path)
        source = config_path
        try:
            with open(config_path, "r") as f:
                for lineno, raw_line in enumerate(f, 1):
                    line = raw_line.split("#", 1)[0].strip()
                    if not line:
                        continue
                    if "=" not in line:
                        raise ConfigError(f"Malformed line {lineno} in {config_path} (missing '='): {line}")
                    k, v = line.split("=", 1)
                    k = k.strip().lower()
                    v = v.strip().strip('"').strip("'").lower()
                    if k not in raw_map:
                        raise ConfigError(f"Unknown config key '{k}' at line {lineno} in {config_path}.")
                    if not v:
                        raise ConfigError(f"Empty value for '{k}' at line {lineno} in {config_path}.")
                    raw_map[k] = v
        except ConfigError:
            raise
        except OSError as e:
            raise ConfigError(f"Cannot read config {config_path}: {e}") from e
    elif config_path not in _missing_config_logged:
        log(f"No config file found at {config_path}. Using dynamic zero-config defaults.")
        _missing_config_logged.add(config_path)

    profiles: dict[str, ProfileConfig] = {}
    for profile in VALID_PROFILES:
        suffix = profile.replace("-", "_")
        boost = _parse_boost_policy(f"disable_boost_{suffix}", raw_map[f"disable_boost_{suffix}"])
        limit = _parse_freq_limit(f"limit_freq_{suffix}", raw_map[f"limit_freq_{suffix}"])
        gpu_level = _parse_gpu_perf_level(f"gpu_perf_level_{suffix}", raw_map[f"gpu_perf_level_{suffix}"])
        sclk = _parse_gpu_mask(f"gpu_sclk_limit_{suffix}", raw_map[f"gpu_sclk_limit_{suffix}"])
        mclk = _parse_gpu_mask(f"gpu_mclk_limit_{suffix}", raw_map[f"gpu_mclk_limit_{suffix}"])
        if (sclk is not None or mclk is not None) and gpu_level in (
            GpuPerfLevel.AUTO,
            GpuPerfLevel.LOW,
            GpuPerfLevel.HIGH,
        ):
            raise ConfigError(
                f"Contradictory GPU config for '{profile}': gpu_perf_level_{suffix}={gpu_level.value} "
                f"conflicts with manual sclk/mclk masks (use 'manual' or 'none')."
            )
        profiles[profile] = ProfileConfig(
            disable_boost=boost,
            limit_freq=limit,
            gpu_perf_level=gpu_level,
            gpu_sclk_limit=sclk,
            gpu_mclk_limit=mclk,
        )

    gpu_filter = _parse_gpu_filter(raw_map["gpu_device_filter"])
    return TunerConfig(profiles=profiles, gpu_device_filter=gpu_filter, source=source)


def write_sysfs_idempotent(
    path: str, value: str | int, dry_run: bool = False, *, check_current: bool = True
) -> tuple[bool, bool]:
    """Write value to a sysfs node only when needed; return (ok, changed)."""
    target = str(value)
    current = _read_text(path) if check_current else None
    if check_current and current == target:
        return True, False
    if dry_run:
        if check_current:
            log(f"[dry-run] Would write '{target}' -> {path} (current: {current})")
        else:
            log(f"[dry-run] Would write '{target}' -> {path}")
        return True, True
    try:
        with open(path, "w") as f:
            f.write(target + "\n")
        return True, True
    except OSError as e:
        log(f"Error writing '{target}' to {path}: {e}")
        return False, False


def _policy_cpu_id(policy_dir: str) -> int:
    """Resolve a representative CPU ID for a cpufreq policy directory."""
    for fname in ("related_cpus", "affected_cpus"):
        raw = _read_text(os.path.join(policy_dir, fname))
        if raw:
            first = raw.split()[0]
            if first.isdigit():
                return int(first)
    base = os.path.basename(policy_dir)
    if base.startswith("policy") and base[6:].isdigit():
        return int(base[6:])
    parent = os.path.basename(os.path.dirname(policy_dir))
    if parent.startswith("cpu") and parent[3:].isdigit():
        return int(parent[3:])
    return 0


def _resolve_nominal_khz(policy_dir: str, sysfs: SysfsPaths, max_f: int | None) -> tuple[int | None, str]:
    """Resolve base nominal frequency in kHz from ACPI CPPC (MHz) or fallback."""
    cpu_id = _policy_cpu_id(policy_dir)
    mhz = _read_int(sysfs.cpu_acpi_nominal_path(cpu_id))
    if mhz is not None and mhz > 0:
        return mhz * 1000, "acpi_cppc/nominal_freq"
    if max_f is not None:
        return int(max_f * 0.70), "70% of cpuinfo_max_freq fallback"
    return None, "unavailable"


def _effective_max_khz(
    policy_dir: str, sysfs: SysfsPaths, boost_policy: BoostPolicy, dry_run: bool
) -> int | None:
    """Resolve post-boost cpuinfo_max_freq, predicting boost transitions during --dry-run."""
    cpuinfo_max = _read_int(os.path.join(policy_dir, "cpuinfo_max_freq"))
    if not dry_run or boost_policy == BoostPolicy.KEEP:
        return cpuinfo_max
    if boost_policy == BoostPolicy.ENABLE:
        pstate_max = _read_int(os.path.join(policy_dir, "amd_pstate_max_freq"))
        candidates = [v for v in (pstate_max, cpuinfo_max) if v is not None and v > 0]
        return max(candidates) if candidates else cpuinfo_max
    nominal, src = _resolve_nominal_khz(policy_dir, sysfs, cpuinfo_max)
    if src == "acpi_cppc/nominal_freq" and nominal is not None:
        if cpuinfo_max is None or nominal < cpuinfo_max:
            return nominal
    return cpuinfo_max


def _resolve_target_khz(
    limit: FreqLimit,
    profile: str,
    policy_dir: str,
    sysfs: SysfsPaths,
    notes: set[str],
    max_f: int | None = None,
) -> int | None:
    """Resolve target scaling_max_freq in kHz for one cpufreq policy after boost is set."""
    min_f = _read_int(os.path.join(policy_dir, "cpuinfo_min_freq"))
    if max_f is None:
        max_f = _read_int(os.path.join(policy_dir, "cpuinfo_max_freq"))

    if limit.mode == FreqLimitMode.AUTO:
        if profile == "power-saver":
            nominal, src = _resolve_nominal_khz(policy_dir, sysfs, max_f)
            if nominal is None:
                notes.add("Nominal and cpuinfo_max_freq unavailable; skipping cap.")
                return None
            if src != "acpi_cppc/nominal_freq":
                notes.add(f"Power-saver autotuning nominal source: {src}.")
            return int(nominal * 0.70)
        if profile == "balanced":
            nominal, src = _resolve_nominal_khz(policy_dir, sysfs, max_f)
            if src != "acpi_cppc/nominal_freq":
                notes.add(f"Balanced autotuning nominal source: {src}.")
            return nominal
        return max_f

    if limit.mode == FreqLimitMode.NONLIN:
        freq = _read_int(os.path.join(policy_dir, "amd_pstate_lowest_nonlinear_freq"))
        if freq is not None and freq > 0:
            return freq
        notes.add("amd_pstate_lowest_nonlinear_freq unavailable; falling back to cpuinfo_min_freq.")
        return min_f

    if limit.mode == FreqLimitMode.BASE:
        nominal, src = _resolve_nominal_khz(policy_dir, sysfs, max_f)
        if src != "acpi_cppc/nominal_freq":
            notes.add(f"Base limit nominal source: {src}.")
        return nominal

    if limit.mode == FreqLimitMode.MIN:
        if min_f is None:
            notes.add("cpuinfo_min_freq unavailable; skipping scaling_max_freq write.")
        return min_f

    if limit.mode == FreqLimitMode.NONE:
        return max_f

    if limit.mode == FreqLimitMode.RATIO:
        # Prefer amd_pstate_max_freq (independent of current boost state) over cpuinfo_max_freq.
        pstate_max = _read_int(os.path.join(policy_dir, "amd_pstate_max_freq"))
        ref = pstate_max if (pstate_max is not None and pstate_max > 0) else max_f
        if ref is None or limit.value is None:
            return None
        return int(ref * float(limit.value))

    return int(limit.value) if limit.value is not None else None


def _clamp_khz(target: int, min_f: int | None, max_f: int | None) -> tuple[int, bool]:
    clamped = target
    if min_f is not None and clamped < min_f:
        clamped = min_f
    if max_f is not None and clamped > max_f:
        clamped = max_f
    return clamped, clamped != target


def _set_cpu_boost(boost_policy: BoostPolicy, sysfs: SysfsPaths, dry_run: bool = False) -> bool:
    """Apply CPU boost policy, keeping global boost at 1 when per-policy boost nodes exist."""
    if boost_policy == BoostPolicy.KEEP:
        log("Boost left untouched (managed by power-profiles-daemon).")
        return True

    enabled = boost_policy == BoostPolicy.ENABLE
    target_val = 1 if enabled else 0
    policy_boosts = [
        os.path.join(d, "boost") for d in sysfs.policy_dirs() if os.path.exists(os.path.join(d, "boost"))
    ]

    all_ok = True
    if policy_boosts:
        # Keep global boost at 1 so power-profiles-daemon per-policy writes do not hit -EINVAL.
        if os.path.exists(sysfs.global_boost_path):
            ok, _ = write_sysfs_idempotent(sysfs.global_boost_path, 1, dry_run=dry_run)
            all_ok &= ok
        changed_count = 0
        for path in policy_boosts:
            ok, changed = write_sysfs_idempotent(path, target_val, dry_run=dry_run)
            all_ok &= ok
            if changed:
                changed_count += 1
        state_lbl = "enabled" if enabled else "disabled"
        log(f"Boost {state_lbl} across {len(policy_boosts)} CPU policies ({changed_count} updated).")
        return all_ok

    if os.path.exists(sysfs.global_boost_path):
        ok, _ = write_sysfs_idempotent(sysfs.global_boost_path, target_val, dry_run=dry_run)
        if ok:
            log(f"Global CPU boost {'enabled' if enabled else 'disabled'} via {sysfs.global_boost_path}.")
        return ok

    log("CPU boost control not available in sysfs; skipping.")
    return True


def _matches_gpu_filter(gpu_filter: str, card_name: str, pci_slot: str | None) -> bool:
    if gpu_filter == "all":
        return True
    if card_name.lower() == gpu_filter:
        return True
    return pci_slot is not None and pci_slot == gpu_filter


def _apply_gpu_settings(
    prof_cfg: ProfileConfig,
    config: TunerConfig,
    sysfs: SysfsPaths,
    *,
    dry_run: bool,
    managed_gpu_cards: set[str],
) -> bool:
    """Apply declarative AMDGPU DPM level and optional clock masks per matching card."""
    all_ok = True
    has_masks = prof_cfg.gpu_sclk_limit is not None or prof_cfg.gpu_mclk_limit is not None

    for card_name, pci_slot, card_dir in sysfs.drm_amdgpu_cards():
        if not _matches_gpu_filter(config.gpu_device_filter, card_name, pci_slot):
            continue

        perf_path = os.path.join(card_dir, "power_dpm_force_performance_level")
        sclk_path = os.path.join(card_dir, "pp_dpm_sclk")
        mclk_path = os.path.join(card_dir, "pp_dpm_mclk")

        if has_masks:
            if not os.path.exists(perf_path):
                log(f"Warning: {perf_path} unavailable for {card_name}; skipping manual clock masks.")
                all_ok = False
                continue

            sclk_ready = prof_cfg.gpu_sclk_limit is not None and os.path.exists(sclk_path)
            mclk_ready = prof_cfg.gpu_mclk_limit is not None and os.path.exists(mclk_path)
            if prof_cfg.gpu_sclk_limit is not None and not sclk_ready:
                log(f"Warning: {sclk_path} unavailable for {card_name}; skipping sclk mask.")
                all_ok = False
            if prof_cfg.gpu_mclk_limit is not None and not mclk_ready:
                log(f"Warning: {mclk_path} unavailable for {card_name}; skipping mclk mask.")
                all_ok = False
            if not (sclk_ready or mclk_ready):
                continue

            ok_manual, _ = write_sysfs_idempotent(perf_path, "manual", dry_run=dry_run)
            if not ok_manual:
                all_ok = False
                continue

            applied_any = False
            if sclk_ready:
                ok_sclk, _ = write_sysfs_idempotent(
                    sclk_path, prof_cfg.gpu_sclk_limit, dry_run=dry_run, check_current=False
                )
                all_ok &= ok_sclk
                if ok_sclk:
                    applied_any = True
                    log(f"Set GPU sclk mask '{prof_cfg.gpu_sclk_limit}' on {card_name}.")
            if mclk_ready:
                ok_mclk, _ = write_sysfs_idempotent(
                    mclk_path, prof_cfg.gpu_mclk_limit, dry_run=dry_run, check_current=False
                )
                all_ok &= ok_mclk
                if ok_mclk:
                    applied_any = True
                    log(f"Set GPU mclk mask '{prof_cfg.gpu_mclk_limit}' on {card_name}.")

            if applied_any:
                managed_gpu_cards.add(card_name)
            else:
                log(f"Warning: manual GPU clock writes failed on {card_name}; reverting DPM to 'auto'.")
                write_sysfs_idempotent(perf_path, "auto", dry_run=dry_run)
                managed_gpu_cards.discard(card_name)
            continue

        if prof_cfg.gpu_perf_level != GpuPerfLevel.NONE:
            if os.path.exists(perf_path):
                ok, changed = write_sysfs_idempotent(perf_path, prof_cfg.gpu_perf_level.value, dry_run=dry_run)
                all_ok &= ok
                if ok:
                    if prof_cfg.gpu_perf_level == GpuPerfLevel.AUTO:
                        managed_gpu_cards.discard(card_name)
                    else:
                        managed_gpu_cards.add(card_name)
                    suffix = "" if changed else " (unchanged)"
                    log(f"GPU {card_name} DPM level: '{prof_cfg.gpu_perf_level.value}'{suffix}.")
            else:
                log(f"Warning: {perf_path} unavailable for {card_name}; skipping DPM level.")
                all_ok = False
            continue

        # gpu_perf_level == NONE and no masks: cleanly exit 'manual' (or any tuner-managed state) -> 'auto'.
        if os.path.exists(perf_path):
            cur_level = _read_text(perf_path)
            should_exit = card_name in managed_gpu_cards or (
                config.manages_gpu() and cur_level == "manual"
            )
            if should_exit:
                ok, _ = write_sysfs_idempotent(perf_path, "auto", dry_run=dry_run)
                all_ok &= ok
                if ok:
                    managed_gpu_cards.discard(card_name)
                    log(f"Exited stale GPU '{cur_level}' DPM state -> 'auto' on {card_name}.")

    return all_ok


def apply_profile_settings(
    profile: str,
    config: TunerConfig,
    sysfs: SysfsPaths,
    *,
    dry_run: bool = False,
    managed_gpu_cards: set[str] | None = None,
) -> bool:
    """Apply boost, CPU scaling_max_freq, and AMDGPU DPM settings in strict order."""
    if profile not in VALID_PROFILES:
        log(f"Warning: ignoring unsupported profile '{profile}'.")
        return False

    if managed_gpu_cards is None:
        managed_gpu_cards = set()

    prof_cfg = config.profiles[profile]
    log(f"Applying settings for profile '{profile}' (source: {config.source})...")

    # Phase 1: Set CPU boost BEFORE reading cpuinfo_max_freq (disabling boost changes cpuinfo_max_freq).
    all_ok = _set_cpu_boost(prof_cfg.disable_boost, sysfs, dry_run=dry_run)

    # Phase 2: Resolve and apply CPU scaling_max_freq caps.
    notes: set[str] = set()
    clamped_any = False
    policy_dirs = sysfs.policy_dirs()
    updated_count = 0
    for policy_dir in policy_dirs:
        min_f = _read_int(os.path.join(policy_dir, "cpuinfo_min_freq"))
        max_f = _effective_max_khz(policy_dir, sysfs, prof_cfg.disable_boost, dry_run)
        target = _resolve_target_khz(prof_cfg.limit_freq, profile, policy_dir, sysfs, notes, max_f=max_f)
        if target is None:
            continue
        target, was_clamped = _clamp_khz(target, min_f, max_f)
        if was_clamped:
            clamped_any = True
        min_path = os.path.join(policy_dir, "scaling_min_freq")
        cur_min = _read_int(min_path)
        if cur_min is not None and target < cur_min:
            ok_min, changed_min = write_sysfs_idempotent(min_path, target, dry_run=dry_run)
            all_ok &= ok_min
            if ok_min and changed_min:
                notes.add("Lowered scaling_min_freq to match target below current floor.")
        ok_max, changed_max = write_sysfs_idempotent(
            os.path.join(policy_dir, "scaling_max_freq"), target, dry_run=dry_run
        )
        all_ok &= ok_max
        if changed_max:
            updated_count += 1

    for note in sorted(notes):
        log(note)
    if clamped_any:
        log("Clamped target CPU frequency to hardware [cpuinfo_min_freq, cpuinfo_max_freq] bounds.")
    log(
        f"Configured CPU scaling_max_freq across {len(policy_dirs)} policies "
        f"({updated_count} updated, limit={prof_cfg.limit_freq.describe()})."
    )

    # Phase 3: Declarative GPU tuning.
    all_ok &= _apply_gpu_settings(
        prof_cfg, config, sysfs, dry_run=dry_run, managed_gpu_cards=managed_gpu_cards
    )
    return all_ok


def restore_all_defaults(
    config: TunerConfig,
    sysfs: SysfsPaths,
    dry_run: bool = False,
    *,
    active_profile: str | None = None,
) -> None:
    """Restore unlocked CPU max frequencies, PPD-coherent boost, and managed GPU DPM."""
    log("Restoring managed hardware settings to defaults...")

    # Temporarily ensure boost=1 while unlocking scaling_max_freq so kernel user_policy.max
    # is lifted to the true turbo ceiling even if PPD currently holds boost=0 (power-saver).
    toggled_boost = config.manages_boost() or active_profile == "power-saver"
    if toggled_boost:
        _set_cpu_boost(BoostPolicy.ENABLE, sysfs, dry_run=dry_run)

    for policy_dir in sysfs.policy_dirs():
        pstate_max = _read_int(os.path.join(policy_dir, "amd_pstate_max_freq"))
        eff_max = _effective_max_khz(policy_dir, sysfs, BoostPolicy.ENABLE, dry_run)
        candidates = [v for v in (pstate_max, eff_max) if v is not None and v > 0]
        if candidates:
            write_sysfs_idempotent(os.path.join(policy_dir, "scaling_max_freq"), max(candidates), dry_run=dry_run)

    if active_profile == "power-saver":
        _set_cpu_boost(BoostPolicy.DISABLE, sysfs, dry_run=dry_run)

    if config.manages_gpu():
        for card_name, pci_slot, card_dir in sysfs.drm_amdgpu_cards():
            if not _matches_gpu_filter(config.gpu_device_filter, card_name, pci_slot):
                continue
            perf_path = os.path.join(card_dir, "power_dpm_force_performance_level")
            if os.path.exists(perf_path):
                write_sysfs_idempotent(perf_path, "auto", dry_run=dry_run)


@contextmanager
def tuner_lock(dry_run: bool = False, lock_path: str | None = None):
    """Serialize sysfs writes across the daemon and manual --apply/--reapply invocations."""
    if dry_run:
        yield
        return

    chosen_path = RUN_LOCK_PATH if lock_path is None else lock_path
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    try:
        lock_dir = os.path.dirname(chosen_path)
        if lock_dir:
            os.makedirs(lock_dir, exist_ok=True)
        fd = os.open(chosen_path, flags, 0o600)
    except OSError:
        if lock_path is not None:
            raise
        runtime_dir = os.environ.get("XDG_RUNTIME_DIR") or "/tmp"
        fallback_path = os.path.join(runtime_dir, f"power-saver-tuner-{os.geteuid()}.lock")
        fallback_dir = os.path.dirname(fallback_path)
        if fallback_dir:
            os.makedirs(fallback_dir, exist_ok=True)
        fd = os.open(fallback_path, flags, 0o600)

    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


def get_current_profile(timeout: float = 10.0) -> str | None:
    """Query power-profiles-daemon over D-Bus via structured busctl JSON output."""
    try:
        res = subprocess.run(
            ["busctl", "--json=short", "get-property", PPD_BUS_NAME, PPD_OBJECT_PATH, PPD_INTERFACE, "ActiveProfile"],
            capture_output=True,
            text=True,
            check=True,
            timeout=timeout,
        )
        try:
            payload = json.loads(res.stdout)
            if isinstance(payload, dict):
                data = payload.get("data")
                if isinstance(data, str) and data:
                    return data
        except json.JSONDecodeError:
            match = re.search(r'"([^"]+)"', res.stdout)
            if match:
                return match.group(1)
    except (subprocess.SubprocessError, OSError) as e:
        log(f"Error querying active profile: {e}")
    return None


def reapply_current_profile(
    config: TunerConfig,
    sysfs: SysfsPaths,
    *,
    delay: float = 0.0,
    retries: int = 5,
    retry_delay: float = 1.0,
    dry_run: bool = False,
    managed_gpu_cards: set[str] | None = None,
    should_stop: Callable[[], bool] | None = None,
    applied_profile_out: list[str] | None = None,
) -> bool:
    """Query ActiveProfile with bounded retries and apply matching settings under lock."""
    if delay > 0:
        log(f"Waiting {delay:.1f}s before reapplying active profile...")
        time.sleep(delay)

    for attempt in range(1, retries + 1):
        if should_stop and should_stop():
            return False
        profile = get_current_profile()
        if profile:
            if profile not in VALID_PROFILES:
                log(f"Warning: ignoring unsupported profile '{profile}'.")
                return False
            if applied_profile_out is not None:
                applied_profile_out[:] = [profile]
            with tuner_lock(dry_run=dry_run):
                return apply_profile_settings(
                    profile, config, sysfs, dry_run=dry_run, managed_gpu_cards=managed_gpu_cards
                )
        if attempt < retries:
            log(f"Active profile unavailable (attempt {attempt}/{retries}); retrying in {retry_delay:.1f}s...")
            time.sleep(retry_delay)

    log("Failed to determine active power profile for reapply.")
    return False


def _reload_config_safe(config_path: str, current: TunerConfig) -> tuple[TunerConfig, bool]:
    """Attempt config reload on SIGHUP/switch; keep previous valid config on error."""
    try:
        return load_config(config_path), True
    except ConfigError as e:
        log(f"Error reloading config {config_path} (keeping previous valid config): {e}")
        return current, False


def _reap_process(proc: subprocess.Popen[bytes] | None) -> int | None:
    if proc is None:
        return None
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
        return proc.returncode
    except OSError as e:
        log(f"Error stopping gdbus monitor: {e}")
        return None
    finally:
        if proc.stdout is not None:
            try:
                proc.stdout.close()
            except OSError:
                pass


def run_daemon(config_path: str, sysfs: SysfsPaths, dry_run: bool = False) -> int:
    """Monitor D-Bus ActiveProfile changes and enforce profile settings."""
    try:
        config = load_config(config_path)
    except ConfigError as e:
        log(f"Configuration error: {e}")
        return 2

    state: dict[str, object] = {"stop": False, "reload": False, "proc_pid": None}
    managed_gpu_cards: set[str] = set()
    applied_any = False
    last_profile: str | None = None

    def handle_stop(signum, frame):
        state["stop"] = True
        pid = state["proc_pid"]
        if isinstance(pid, int):
            try:
                os.kill(pid, signal.SIGTERM)
            except OSError:
                pass

    def handle_reload(signum, frame):
        state["reload"] = True

    signal.signal(signal.SIGTERM, handle_stop)
    signal.signal(signal.SIGINT, handle_stop)
    if hasattr(signal, "SIGHUP"):
        signal.signal(signal.SIGHUP, handle_reload)

    log("Starting power-saver-tuner in daemon mode...")
    profile_out: list[str] = []
    if reapply_current_profile(
        config,
        sysfs,
        delay=0.0,
        retries=3,
        retry_delay=1.0,
        dry_run=dry_run,
        managed_gpu_cards=managed_gpu_cards,
        should_stop=lambda: bool(state["stop"]),
        applied_profile_out=profile_out,
    ):
        applied_any = True
        if profile_out:
            last_profile = profile_out[0]
    elif profile_out:
        applied_any = True
        last_profile = profile_out[0]
    elif state["stop"]:
        return 0
    else:
        log("No active profile detected on start; leaving hardware defaults until PPD signals.")

    cmd = ["gdbus", "monitor", "--system", "--dest", PPD_BUS_NAME, "--object-path", PPD_OBJECT_PATH]
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
    except OSError as e:
        log(f"Error starting gdbus monitor: {e}")
        if applied_any:
            active_prof = get_current_profile(timeout=3.0) or last_profile
            with tuner_lock(dry_run=dry_run):
                restore_all_defaults(config, sysfs, dry_run=dry_run, active_profile=active_prof)
        return 1

    state["proc_pid"] = proc.pid

    assert proc.stdout is not None
    fd = proc.stdout.fileno()
    buf = b""
    exit_code = 0

    try:
        while not state["stop"]:
            if state["reload"]:
                state["reload"] = False
                log("Received SIGHUP; reloading configuration...")
                config, ok = _reload_config_safe(config_path, config)
                if ok:
                    reload_profile: list[str] = []
                    if reapply_current_profile(
                        config,
                        sysfs,
                        retries=2,
                        retry_delay=0.5,
                        dry_run=dry_run,
                        managed_gpu_cards=managed_gpu_cards,
                        should_stop=lambda: bool(state["stop"]),
                        applied_profile_out=reload_profile,
                    ) or reload_profile:
                        applied_any = True
                        if reload_profile:
                            last_profile = reload_profile[0]

            try:
                ready, _, _ = select.select([fd], [], [], 1.0)
            except InterruptedError:
                continue

            if not ready:
                if proc.poll() is not None:
                    break
                continue

            chunk = os.read(fd, 4096)
            if not chunk:
                break
            buf += chunk
            while b"\n" in buf:
                raw_line, buf = buf.split(b"\n", 1)
                line = raw_line.decode("utf-8", errors="replace")
                if "PropertiesChanged" in line and "ActiveProfile" in line:
                    match = _ACTIVE_PROFILE_LINE_RE.search(line)
                    if match:
                        new_profile = match.group(1)
                        if new_profile not in VALID_PROFILES:
                            log(f"Warning: ignoring unsupported profile '{new_profile}'.")
                            continue
                        config, _ = _reload_config_safe(config_path, config)
                        with tuner_lock(dry_run=dry_run):
                            apply_profile_settings(
                                new_profile,
                                config,
                                sysfs,
                                dry_run=dry_run,
                                managed_gpu_cards=managed_gpu_cards,
                            )
                        applied_any = True
                        last_profile = new_profile

        if state["stop"]:
            if applied_any:
                log("Shutdown requested; restoring managed defaults...")
                active_prof = get_current_profile(timeout=3.0) or last_profile
                with tuner_lock(dry_run=dry_run):
                    restore_all_defaults(config, sysfs, dry_run=dry_run, active_profile=active_prof)
            exit_code = 0
        else:
            rc = _reap_process(proc)
            state["proc_pid"] = None
            log(f"gdbus monitor exited unexpectedly (rc={rc}); exiting for systemd restart.")
            exit_code = 1
    finally:
        _reap_process(proc)
        state["proc_pid"] = None

    return exit_code


def main(argv: list[str] | None = None) -> int:
    """Parse CLI arguments and run validation, one-shot apply/reapply, or daemon."""
    parser = argparse.ArgumentParser(description="Power Saver Tuner for AMD systems")
    parser.add_argument("--config", default=CONF_PATH, help="Path to config file")
    parser.add_argument(
        "--delay",
        type=float,
        default=0.0,
        help="Optional delay in seconds before reapplying profile (used with --reapply)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Log planned sysfs changes without writing to hardware or requiring root",
    )

    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument(
        "--validate-config",
        action="store_true",
        help="Validate configuration file and exit without modifying hardware",
    )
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
        help="Run in daemon mode monitoring D-Bus (default)",
    )

    args = parser.parse_args(argv)
    if not (0.0 <= args.delay < float("inf")):
        parser.error("--delay must be >= 0")

    if args.validate_config:
        try:
            cfg = load_config(args.config)
        except ConfigError as e:
            log(f"Validation failed: {e}")
            return 2
        log(f"Config valid ({cfg.source}; gpu_filter={cfg.gpu_device_filter}).")
        return 0

    if not args.dry_run and os.geteuid() != 0:
        log("ERROR: Root privileges required to write sysfs power settings (or pass --dry-run).")
        return 1

    sysfs = SysfsPaths()

    if args.apply:
        try:
            cfg = load_config(args.config)
        except ConfigError as e:
            log(f"Configuration error: {e}")
            return 2
        with tuner_lock(dry_run=args.dry_run):
            ok = apply_profile_settings(args.apply, cfg, sysfs, dry_run=args.dry_run)
        return 0 if ok else 1

    if args.reapply:
        try:
            cfg = load_config(args.config)
        except ConfigError as e:
            log(f"Configuration error: {e}")
            return 2
        ok = reapply_current_profile(cfg, sysfs, delay=args.delay, dry_run=args.dry_run)
        return 0 if ok else 1

    return run_daemon(args.config, sysfs, dry_run=args.dry_run)


if __name__ == "__main__":
    sys.exit(main())
