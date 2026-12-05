#!/usr/bin/env python3
"""Interactive HTML dashboard generator for power-saver-tuner benchmarks.

Ingests one or more JSON reports emitted by benchmark.py (supporting 'ab' v1/v2,
'sweep' v2, and 'current' schemas) or previously generated dashboard HTML files,
and produces a self-contained interactive HTML dashboard with DOM generation
timestamps, non-destructive report archiving, and live browser JSON loading.
"""
import argparse
import datetime
import glob
import hashlib
import html as html_lib
import json
import os
import re
import shutil
import statistics
import sys
import tempfile

ALL_WORKLOADS = ("idle", "burst", "st", "mt")

ANALYTICS_DIR = os.path.dirname(os.path.abspath(__file__))
TEMPLATES_DIR = os.path.join(ANALYTICS_DIR, "templates")
STATIC_DIR = os.path.join(ANALYTICS_DIR, "static")
DEFAULT_RUNS_DIR = os.path.join(ANALYTICS_DIR, "runs")
DEFAULT_REPORTS_DIR = os.path.join(ANALYTICS_DIR, "reports")
DEFAULT_OUT_PATH = os.path.join(ANALYTICS_DIR, "dashboard.html")

PRELOADED_DATA_RE = re.compile(
    r'<script\s+id="preloaded-data"\s+type="application/json">([\s\S]*?)</script>'
)
META_GENERATED_RE = re.compile(
    r'<meta\s+name="generated-at"\s+content="([^"]+)"\s*/?>'
)
HTML_GENERATED_ATTR_RE = re.compile(r'data-generated-at="([^"]+)"')


def round_num(val, digits=3):
    """Round finite numeric values; return None for missing or non-numeric data."""
    if isinstance(val, bool) or val is None:
        return None
    try:
        num = float(val)
    except (TypeError, ValueError):
        return None
    if num != num or num in (float("inf"), float("-inf")):
        return None
    return round(num, digits)


def parse_mhz_from_khz_list(values):
    """Convert a list of sysfs kHz strings/ints into a rounded integer MHz cap."""
    if not isinstance(values, list):
        values = [values] if values is not None else []
    parsed = []
    for item in values:
        try:
            khz = int(str(item).strip())
            if khz > 0:
                parsed.append(khz)
        except (TypeError, ValueError):
            continue
    return round(max(parsed) / 1000.0) if parsed else None


def parse_boost(state):
    """Extract CPU boost state (0, 1, or None) from a cell/run state snapshot."""
    if not isinstance(state, dict):
        return None
    raw = state.get("boost")
    if isinstance(raw, list) and raw:
        val = str(raw[0]).strip()
        if val in ("0", "1"):
            return int(val)
    gb = str(state.get("global_boost", "")).strip()
    if gb in ("0", "1"):
        return int(gb)
    return None


def join_unique(values):
    """Return comma-joined unique non-error sysfs string values."""
    if isinstance(values, dict):
        values = list(values.values())
    elif not isinstance(values, list):
        values = [values] if values is not None else []
    seen = []
    for item in values:
        s = str(item).strip()
        if s and not s.startswith("<ERR:") and s not in seen:
            seen.append(s)
    return ",".join(seen) if seen else None


def detect_drift(before, after):
    """Return comma-joined state keys that changed between before and after snapshots."""
    if not isinstance(before, dict) or not isinstance(after, dict):
        return ""
    keys = sorted(set(before.keys()) | set(after.keys()))
    changed = [k for k in keys if before.get(k) != after.get(k)]
    return ",".join(changed)


def detect_gpu_is_soc(runs, gpu_labels):
    """Classify whether amdgpu PPT reports whole-SoC APU power or discrete GPU power.

    Returns (is_soc, reason, confidence) where confidence is 'high', 'medium', or 'low'.
    """
    idle_rapl = [r["rapl_avg_w"] for r in runs if r.get("workload") == "idle" and r.get("rapl_avg_w") is not None]
    idle_gpu = [r["amdgpu_avg_w_total"] for r in runs if r.get("workload") == "idle" and r.get("amdgpu_avg_w_total") is not None]
    burst_rapl = [r["rapl_avg_w"] for r in runs if r.get("workload") == "burst" and r.get("rapl_avg_w") is not None]
    burst_gpu = [r["amdgpu_avg_w_total"] for r in runs if r.get("workload") == "burst" and r.get("amdgpu_avg_w_total") is not None]
    st_rapl = [r["rapl_avg_w"] for r in runs if r.get("workload") == "st" and r.get("rapl_avg_w") is not None]
    st_gpu = [r["amdgpu_avg_w_total"] for r in runs if r.get("workload") == "st" and r.get("amdgpu_avg_w_total") is not None]
    mt_rapl = [r["rapl_avg_w"] for r in runs if r.get("workload") == "mt" and r.get("rapl_avg_w") is not None]
    mt_gpu = [r["amdgpu_avg_w_total"] for r in runs if r.get("workload") == "mt" and r.get("amdgpu_avg_w_total") is not None]

    if not idle_gpu and not burst_gpu and not st_gpu and not mt_gpu:
        return False, "No AMDGPU power readings found", "low"

    if idle_rapl and idle_gpu and mt_rapl and mt_gpu:
        med_ir = statistics.median(idle_rapl)
        med_ig = statistics.median(idle_gpu)
        med_mr = statistics.median(mt_rapl)
        med_mg = statistics.median(mt_gpu)
        delta_r = med_mr - med_ir
        delta_g = med_mg - med_ig
        if delta_r > 2.0:
            ratio = delta_g / delta_r
            if ratio > 0.45 and med_mg <= med_mr * 1.25:
                return True, (
                    f"APU SoC PPT: AMDGPU power tracks CPU MT load "
                    f"(+{delta_g:.1f} W vs RAPL +{delta_r:.1f} W); not added to RAPL"
                ), "high"
            if ratio < 0.25 or med_ig > med_ir * 1.25:
                return False, (
                    f"Discrete GPU: AMDGPU power is independent of CPU MT load "
                    f"(+{delta_g:.1f} W vs RAPL +{delta_r:.1f} W); added to RAPL"
                ), "high"

    if st_rapl and st_gpu and mt_rapl and mt_gpu:
        med_sr = statistics.median(st_rapl)
        med_sg = statistics.median(st_gpu)
        med_mr = statistics.median(mt_rapl)
        med_mg = statistics.median(mt_gpu)
        delta_r = med_mr - med_sr
        delta_g = med_mg - med_sg
        if delta_r > 2.0:
            ratio = delta_g / delta_r
            if ratio > 0.35 and med_mg <= med_mr * 1.25:
                return True, (
                    f"APU SoC PPT: AMDGPU power tracks CPU ST->MT load "
                    f"(+{delta_g:.1f} W vs RAPL +{delta_r:.1f} W); not added to RAPL"
                ), "high"
            if ratio < 0.20:
                return False, (
                    f"Discrete GPU: AMDGPU power is independent of CPU ST->MT load "
                    f"(+{delta_g:.1f} W vs RAPL +{delta_r:.1f} W); added to RAPL"
                ), "high"

    if idle_rapl and idle_gpu and burst_rapl and burst_gpu:
        med_ir = statistics.median(idle_rapl)
        med_ig = statistics.median(idle_gpu)
        med_br = statistics.median(burst_rapl)
        med_bg = statistics.median(burst_gpu)
        delta_r = med_br - med_ir
        delta_g = med_bg - med_ig
        if delta_r > 1.0:
            ratio = delta_g / delta_r
            if ratio > 0.45 and med_bg <= med_br * 1.35:
                return True, (
                    f"APU SoC PPT: AMDGPU power tracks CPU burst load "
                    f"(+{delta_g:.1f} W vs RAPL +{delta_r:.1f} W); not added to RAPL"
                ), "medium"

    if idle_rapl and idle_gpu:
        med_ir = statistics.median(idle_rapl)
        med_ig = statistics.median(idle_gpu)
        has_ppt = any(str(v).upper() == "PPT" for v in (gpu_labels or {}).values())
        if has_ppt and med_ir > 0 and abs(med_ig - med_ir) / max(med_ig, med_ir) < 0.15:
            return True, "APU SoC PPT: idle AMDGPU PPT matches RAPL package power", "low"
        if has_ppt and med_ig <= 12.0 and med_ir <= 12.0 and med_ig >= med_ir * 0.7:
            return True, (
                f"APU SoC PPT: low idle PPT envelope ({med_ig:.1f} W vs RAPL {med_ir:.1f} W) "
                f"without MT workload; not added to RAPL"
            ), "low"

    return False, "Discrete GPU mode assumed (AMDGPU power summed with RAPL)", "low"


def normalize_ppd_version(raw_ver):
    """Collapse multiline ppd_version string into one compact line."""
    if not raw_ver:
        return None
    parts = [p.strip() for p in str(raw_ver).splitlines() if p.strip()]
    return " / ".join(parts) if parts else None


def is_compact_dataset(obj):
    """Return True if obj matches the canonical compact v1 dataset schema."""
    return (
        isinstance(obj, dict)
        and obj.get("v") == 1
        and isinstance(obj.get("filename"), str)
        and isinstance(obj.get("meta"), dict)
        and isinstance(obj.get("cells"), list)
        and isinstance(obj.get("runs"), list)
    )


def compact_dataset(raw, filename, display_name=None):
    """Validate and compact a raw benchmark.py JSON document into canonical form."""
    if not isinstance(raw, dict):
        raise ValueError("top-level JSON value is not an object")
    if is_compact_dataset(raw):
        if raw["runs"] and isinstance(raw["runs"][0], list):
            return raw

    meta = raw.get("meta")
    runs = raw.get("runs")
    if not isinstance(meta, dict) or not isinstance(runs, list):
        raise ValueError("missing required 'meta' object or 'runs' list")

    args = meta.get("args") if isinstance(meta.get("args"), dict) else {}
    cal = raw.get("calibration") if isinstance(raw.get("calibration"), dict) else {}

    gpu_sensors = meta.get("gpu_power_sensors") if isinstance(meta.get("gpu_power_sensors"), dict) else {}
    gpu_labels = {
        card: (info.get("label") if isinstance(info, dict) else str(info))
        for card, info in gpu_sensors.items()
    }
    gpu_is_soc, gpu_reason, gpu_conf = detect_gpu_is_soc(runs, gpu_labels)

    cell_index = {}
    cells_list = []

    def get_cell_idx(rec):
        rep = int(rec.get("rep", 0))
        profile = str(rec.get("profile") or "unknown")
        cond = str(rec.get("condition") or "unknown")
        key = (rep, profile, cond)
        if key in cell_index:
            return cell_index[key]

        sb = rec.get("state_before") if isinstance(rec.get("state_before"), dict) else {}
        settled = None
        for cm in raw.get("cells") or []:
            if (
                isinstance(cm, dict)
                and int(cm.get("rep", -1)) == rep
                and str(cm.get("profile") or "unknown") == profile
                and str(cm.get("condition") or "unknown") == cond
            ):
                settled = 1 if cm.get("settled") else 0
                if not sb and isinstance(cm.get("state"), dict):
                    sb = cm["state"]
                break

        idx = len(cells_list)
        cell_index[key] = idx
        cells_list.append([
            rep,
            profile,
            cond,
            settled if settled is not None else 1,
            parse_mhz_from_khz_list(sb.get("scaling_max_freq")),
            parse_mhz_from_khz_list(sb.get("scaling_min_freq")),
            parse_boost(sb),
            join_unique(sb.get("energy_performance_preference")),
            join_unique(sb.get("scaling_governor")),
            join_unique(sb.get("gpu_dpm")),
        ])
        return idx

    compact_runs = []
    ec_lag_count = 0
    for rec in runs:
        if not isinstance(rec, dict) or "workload" not in rec:
            continue
        cidx = get_cell_idx(rec)
        elapsed_s = round_num(rec.get("elapsed_s"))
        rapl_j = round_num(rec.get("rapl_j"))
        bat_w = round_num(rec.get("bat_avg_w"))
        bat_j = round_num(rec.get("bat_j"))
        if bat_j is None and bat_w is not None and elapsed_s is not None and elapsed_s > 0:
            bat_j = round_num(bat_w * elapsed_s)
        if bat_j is not None and rapl_j is not None and bat_j < rapl_j * 0.98:
            bat_j = None
            ec_lag_count += 1
        elif rec.get("bat_j_ec_lag_raw") is not None:
            ec_lag_count += 1

        fpeak = rec.get("freq_peak_core_mean_mhz")
        if fpeak is None:
            fpeak = rec.get("freq_top1_mean_mhz")
        if fpeak is None:
            fpeak = rec.get("freq_max_mhz")

        units = rec.get("units_per_worker")
        if units is None:
            units = rec.get("burst_units")

        compact_runs.append([
            cidx,
            str(rec["workload"]),
            elapsed_s,
            rapl_j,
            round_num(rec.get("rapl_avg_w")),
            round_num(rec.get("amdgpu_avg_w_total")),
            bat_w,
            bat_j,
            round_num(rec.get("duration_s")),
            rec.get("workers"),
            units,
            round_num(rec.get("lat_p50_ms")),
            round_num(rec.get("lat_p95_ms")),
            round_num(rec.get("lat_max_ms")),
            rec.get("missed_slots"),
            rec.get("chunks"),
            round_num(rec.get("freq_mean_mhz"), 1),
            round_num(fpeak, 1),
            round_num(rec.get("temp_start_c"), 2),
            round_num(rec.get("temp_max_c"), 2),
            round_num(rec.get("cooldown_s"), 2),
            round_num(rec.get("fan_rpm_max_any"), 0),
            detect_drift(rec.get("state_before"), rec.get("state_after")),
        ])

    if not compact_runs:
        raise ValueError("dataset contains zero valid workload records")

    warnings_list = list(raw.get("warnings") or [])
    if ec_lag_count and not any("Battery EC lag" in str(w) for w in warnings_list):
        warnings_list.append(
            f"Battery EC lag detected on {ec_lag_count} run(s) (measured battery J < RAPL package J); "
            f"bat_j omitted for those runs — use RAPL + steady-state overhead instead."
        )

    shown_name = display_name if display_name else os.path.basename(filename)
    stem = os.path.splitext(shown_name)[0].replace("/", "-")
    run_id = stem[len("benchmark-"):] if stem.startswith("benchmark-") else stem

    return {
        "v": 1,
        "id": run_id,
        "filename": shown_name,
        "meta": {
            "hostname": meta.get("hostname") or "unknown",
            "timestamp": meta.get("timestamp") or "",
            "kernel": meta.get("kernel") or "",
            "ppd_version": normalize_ppd_version(meta.get("ppd_version")),
            "amd_pstate_status": meta.get("amd_pstate_status"),
            "cpu_count": meta.get("cpu_count"),
            "ac_online": meta.get("ac_online"),
            "config_sha256": meta.get("config_sha256"),
            "rapl_available": meta.get("rapl_available"),
            "mode": args.get("mode") or "ab",
            "reps": args.get("reps"),
            "profiles": args.get("profiles"),
            "sweep_profile": args.get("sweep_profile"),
            "sweep_caps": args.get("sweep_caps"),
            "sweep_gpu": args.get("sweep_gpu"),
            "gpu_labels": gpu_labels,
            "gpu_is_soc": gpu_is_soc,
            "gpu_is_soc_reason": gpu_reason,
            "gpu_is_soc_confidence": gpu_conf,
        },
        "cal": {
            "rate": round_num(cal.get("rate_units_per_s"), 2),
            "work_units": cal.get("work_units"),
            "burst_units": cal.get("burst_units"),
        },
        "warnings": warnings_list,
        "cells": cells_list,
        "runs": compact_runs,
    }


def extract_preloaded_json_text(html_text):
    """Extract raw JSON payload string from the preloaded-data script tag."""
    m = PRELOADED_DATA_RE.search(html_text)
    if not m:
        raise ValueError("HTML does not contain a 'preloaded-data' JSON block")
    return m.group(1)


def extract_datasets_from_html(html_path):
    """Parse and validate compact datasets embedded inside a generated dashboard HTML."""
    with open(html_path, "r", encoding="utf-8") as f:
        html_text = f.read()
    payload_text = extract_preloaded_json_text(html_text)
    parsed = json.loads(payload_text)
    if not isinstance(parsed, list):
        raise ValueError("preloaded-data JSON payload is not a list")
    valid = []
    for idx, item in enumerate(parsed):
        if not is_compact_dataset(item):
            raise ValueError(f"invalid compact dataset at preloaded-data index {idx}")
        valid.append(item)
    return valid


def extract_generated_at_from_html(html_text):
    """Extract ISO generation timestamp from HTML meta tag or root attribute."""
    m = META_GENERATED_RE.search(html_text)
    if m:
        return m.group(1).strip()
    m = HTML_GENERATED_ATTR_RE.search(html_text)
    if m:
        return m.group(1).strip()
    return None


def format_archive_timestamp(html_path):
    """Derive a YYYYMMDD-HHMMSS timestamp for archiving an existing dashboard HTML."""
    try:
        with open(html_path, "r", encoding="utf-8") as f:
            html_text = f.read()
        iso_ts = extract_generated_at_from_html(html_text)
        if iso_ts:
            dt = datetime.datetime.fromisoformat(iso_ts)
            return dt.strftime("%Y%m%d-%H%M%S")
    except Exception:
        pass
    mtime = os.path.getmtime(html_path)
    return datetime.datetime.fromtimestamp(mtime).strftime("%Y%m%d-%H%M%S")


def payload_digest(datasets):
    """Compute a deterministic SHA-256 digest of the preloaded datasets array."""
    canonical = json.dumps(datasets, separators=(",", ":"), sort_keys=True)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def dataset_key(ds):
    """Return canonical identity key for deduplicating and merging datasets."""
    meta = ds.get("meta") if isinstance(ds.get("meta"), dict) else {}
    return (
        ds.get("filename") or "",
        meta.get("timestamp") or "",
        meta.get("hostname") or "",
    )


def merge_datasets(base_datasets, incoming_datasets):
    """Deduplicate and merge datasets while preserving order and letting incoming win."""
    result = []
    key_to_idx = {}
    for ds in list(base_datasets) + list(incoming_datasets):
        key = dataset_key(ds)
        if key in key_to_idx:
            result[key_to_idx[key]] = ds
        else:
            key_to_idx[key] = len(result)
            result.append(ds)
    return result


def normalize_dataset_filename(path, runs_dir=DEFAULT_RUNS_DIR):
    """Return path relative to runs_dir for nested run files, else its basename."""
    real_path = os.path.realpath(path)
    real_runs = os.path.realpath(runs_dir)
    if os.path.isdir(real_runs):
        try:
            if os.path.commonpath([real_path, real_runs]) == real_runs:
                return os.path.relpath(real_path, real_runs).replace(os.sep, "/")
        except ValueError:
            pass
    return os.path.basename(path)


def reconcile_host_gpu_models(datasets):
    """Propagate high-confidence MT APU/dGPU classification to sibling datasets on the same host."""
    proven = {}
    for ds in datasets:
        meta = ds.get("meta") if isinstance(ds.get("meta"), dict) else {}
        host = meta.get("hostname")
        if host and host != "unknown" and meta.get("gpu_is_soc_confidence") == "high":
            proven[host] = (bool(meta.get("gpu_is_soc")), ds.get("filename") or "MT dataset")

    for ds in datasets:
        meta = ds.get("meta") if isinstance(ds.get("meta"), dict) else {}
        host = meta.get("hostname")
        if not host or host not in proven:
            continue
        if meta.get("gpu_is_soc_confidence") in ("high", "manual"):
            continue
        host_is_soc, src_fn = proven[host]
        meta["gpu_is_soc"] = host_is_soc
        meta["gpu_is_soc_confidence"] = "inherited"
        meta["gpu_is_soc_reason"] = (
            f"Inherited from {host} MT dataset ({src_fn}): APU SoC PPT (not added to RAPL)"
            if host_is_soc
            else f"Inherited from {host} MT dataset ({src_fn}): Discrete GPU (added to RAPL)"
        )
    return datasets


def discover_benchmark_json_in_dir(directory, recursive=False):
    """Find sorted non-hidden *.json files in directory (optionally recursive)."""
    found = []
    if not os.path.isdir(directory):
        return found
    if recursive:
        for root, dirs, files in os.walk(directory):
            dirs.sort()
            for name in sorted(files):
                if not name.startswith(".") and name.endswith(".json"):
                    found.append(os.path.join(root, name))
    else:
        found.extend(
            p for p in sorted(glob.glob(os.path.join(directory, "*.json")))
            if not os.path.basename(p).startswith(".")
        )
    return found


def discover_input_files(
    inputs,
    recursive=False,
    runs_dir=DEFAULT_RUNS_DIR,
):
    """Resolve input JSON/HTML files or directories into a sorted, deduplicated list."""
    candidates = []
    if not inputs:
        candidates.extend(discover_benchmark_json_in_dir(runs_dir, recursive=True))
    else:
        for item in inputs:
            if os.path.isdir(item):
                candidates.extend(discover_benchmark_json_in_dir(item, recursive=recursive))
            elif os.path.isfile(item):
                candidates.append(item)
            else:
                matches = sorted(glob.glob(item))
                if matches:
                    candidates.extend(matches)
                else:
                    print(f"[dashboard] Warning: input not found: {item}", file=sys.stderr)

    seen = set()
    unique = []
    for path in candidates:
        real = os.path.realpath(path)
        if real not in seen:
            seen.add(real)
            unique.append(path)
    return unique


def load_datasets(paths, runs_dir=DEFAULT_RUNS_DIR):
    """Load datasets from benchmark JSON or previously generated dashboard HTML files."""
    datasets = []
    for path in paths:
        try:
            if path.lower().endswith(".html"):
                datasets.extend(extract_datasets_from_html(path))
            else:
                with open(path, "r", encoding="utf-8") as f:
                    raw = json.load(f)
                display_name = normalize_dataset_filename(path, runs_dir=runs_dir)
                datasets.append(compact_dataset(raw, path, display_name=display_name))
        except Exception as e:
            print(f"[dashboard] Warning: skipping '{path}': {e}", file=sys.stderr)
    return datasets


def load_assets(templates_dir=TEMPLATES_DIR, static_dir=STATIC_DIR):
    """Read HTML template, CSS stylesheets, and client JS from disk."""
    with open(os.path.join(templates_dir, "index.html"), "r", encoding="utf-8") as f:
        template = f.read()
    with open(os.path.join(static_dir, "base.css"), "r", encoding="utf-8") as f:
        base_css = f.read().strip()
    with open(os.path.join(static_dir, "browser-theme.css"), "r", encoding="utf-8") as f:
        browser_theme_css = f.read().strip()
    with open(os.path.join(static_dir, "app.js"), "r", encoding="utf-8") as f:
        app_js = f.read().rstrip()
    return {
        "template": template,
        "base_css": base_css,
        "browser_theme_css": browser_theme_css,
        "app_js": app_js,
    }


def indent_block(text, spaces=4):
    """Indent non-empty lines in text by a fixed number of spaces."""
    prefix = " " * spaces
    return "\n".join(f"{prefix}{line}" if line.strip() else "" for line in text.splitlines())


def render_html(datasets, target, title, generated_at=None, assets=None):
    """Render self-contained HTML for either 'browser' or Antigravity 'artifact'."""
    loaded_assets = assets if assets is not None else load_assets()
    dt = generated_at if generated_at is not None else datetime.datetime.now().astimezone()
    if dt.tzinfo is None:
        dt = dt.astimezone()
    iso_ts = dt.isoformat(timespec="seconds")
    tz_label = dt.strftime("%Z").strip() or dt.strftime("%z")
    label_ts = f"{dt.strftime('%Y-%m-%d %H:%M:%S')} {tz_label}".strip()

    safe_title = html_lib.escape(title, quote=True)
    safe_iso = html_lib.escape(iso_ts, quote=True)
    safe_label = html_lib.escape(label_ts, quote=True)

    theme_block = ""
    if target == "browser":
        indented_theme = indent_block(loaded_assets["browser_theme_css"], spaces=4)
        theme_block = f'  <style id="browser-theme">\n{indented_theme}\n  </style>\n'

    indented_base = indent_block(loaded_assets["base_css"], spaces=4)
    base_block = f'  <style>\n{indented_base}\n  </style>\n'

    theme_toggle = (
        '            <button id="theme-toggle-btn" type="button" class="inline-flex items-center text-xs font-medium px-2.5 py-1 rounded-md text-[var(--secondary-foreground)] hover:bg-[var(--card)] transition" title="Switch light/dark theme">Theme</button>\n'
        if target == "browser" else ""
    )

    payload = json.dumps(datasets, separators=(",", ":")).replace("</", "<\\/")
    return (
        loaded_assets["template"]
        .replace("__TITLE__", safe_title)
        .replace("__GENERATED_AT_ISO__", safe_iso)
        .replace("__GENERATED_AT_LABEL__", safe_label)
        .replace("__THEME_BLOCK__", theme_block)
        .replace("__BASE_STYLE__", base_block)
        .replace("__THEME_TOGGLE__", theme_toggle)
        .replace("__APP_JS__", loaded_assets["app_js"])
        .replace("__PRELOADED_JSON__", payload)
    )


def archive_existing_report(out_path, archive_dir, new_datasets, policy="on-data-change"):
    """Copy existing out_path into archive_dir according to policy before overwriting."""
    if policy == "never" or not os.path.exists(out_path):
        return None

    if policy == "on-data-change":
        try:
            existing_datasets = extract_datasets_from_html(out_path)
        except Exception:
            existing_datasets = None
        if existing_datasets is not None and payload_digest(existing_datasets) == payload_digest(new_datasets):
            return None

    os.makedirs(archive_dir, exist_ok=True)
    stem = os.path.splitext(os.path.basename(out_path))[0]
    ts_str = format_archive_timestamp(out_path)
    candidate = os.path.join(archive_dir, f"{stem}-{ts_str}.html")
    suffix = 1
    while os.path.exists(candidate):
        candidate = os.path.join(archive_dir, f"{stem}-{ts_str}-{suffix}.html")
        suffix += 1
    shutil.copy2(out_path, candidate)
    return candidate


def atomic_write_text(out_path, content):
    """Write content to out_path atomically via a same-directory temporary file."""
    out_dir = os.path.dirname(os.path.abspath(out_path)) or "."
    os.makedirs(out_dir, exist_ok=True)
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=out_dir,
            prefix=".tmp-dashboard-",
            suffix=".html",
            delete=False,
        ) as tmp_file:
            tmp_path = tmp_file.name
            tmp_file.write(content)
        os.chmod(tmp_path, 0o644)
        os.replace(tmp_path, out_path)
        tmp_path = None
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def parse_args(argv=None):
    """Parse CLI arguments."""
    parser = argparse.ArgumentParser(
        description="Generate an interactive HTML analysis dashboard from power-saver-tuner benchmark JSON or HTML files."
    )
    parser.add_argument(
        "inputs",
        nargs="*",
        help="Benchmark/sweep JSON files, existing dashboard HTML files, or directories to ingest (default: analytics/runs recursively)",
    )
    parser.add_argument(
        "-r",
        "--recursive",
        action="store_true",
        help="Recursively scan input directories for *.json",
    )
    parser.add_argument(
        "--out",
        default=DEFAULT_OUT_PATH,
        help=f"Output HTML file path (default: {DEFAULT_OUT_PATH})",
    )
    parser.add_argument(
        "--target",
        choices=("browser", "artifact"),
        default="browser",
        help="Output target: standalone 'browser' HTML with fallback theme or Antigravity 'artifact'",
    )
    parser.add_argument(
        "--title",
        default="Power Saver Tuner — Benchmark Analysis Dashboard",
        help="Custom dashboard title",
    )
    parser.add_argument(
        "--allow-empty",
        action="store_true",
        help="Emit an empty dashboard ready for browser drag-and-drop if no input datasets are found",
    )
    parser.add_argument(
        "--merge-existing",
        action="store_true",
        help="Merge datasets already embedded in --out (if it exists) with newly loaded inputs",
    )
    parser.add_argument(
        "--archive-policy",
        choices=("on-data-change", "always", "never"),
        default="on-data-change",
        help="When to archive previous --out report before overwriting (default: on-data-change)",
    )
    parser.add_argument(
        "--archive-dir",
        default=DEFAULT_REPORTS_DIR,
        help=f"Directory for archived historical reports (default: {DEFAULT_REPORTS_DIR})",
    )
    return parser.parse_args(argv)


def main(argv=None):
    """Ingest benchmark datasets, optionally archive previous report, and write HTML."""
    args = parse_args(argv)
    paths = discover_input_files(args.inputs, recursive=args.recursive)
    loaded = load_datasets(paths)

    existing = []
    if args.merge_existing and os.path.exists(args.out):
        try:
            existing = extract_datasets_from_html(args.out)
        except Exception as e:
            print(f"[dashboard] Warning: could not read existing '{args.out}' for merge: {e}", file=sys.stderr)

    datasets = merge_datasets(existing, loaded)
    if not datasets and not args.allow_empty:
        print(
            "[dashboard] ERROR: no valid benchmark JSON datasets found (use --allow-empty to build an empty shell).",
            file=sys.stderr,
        )
        return 2

    reconcile_host_gpu_models(datasets)

    archived_path = archive_existing_report(
        args.out,
        args.archive_dir,
        datasets,
        policy=args.archive_policy,
    )
    if archived_path:
        print(f"[dashboard] Archived previous report to {archived_path}")

    html = render_html(datasets, target=args.target, title=args.title)
    atomic_write_text(args.out, html)
    print(f"[dashboard] Wrote {args.out} ({len(datasets)} dataset(s), target={args.target})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
