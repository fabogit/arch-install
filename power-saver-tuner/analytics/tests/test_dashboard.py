"""Portable stdlib unittest suite for analytics/dashboard.py."""
import datetime
import json
import os
import re
import sys
import tempfile
import types
import unittest
from unittest import mock

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
ANALYTICS_DIR = os.path.dirname(TESTS_DIR)
REPO_DIR = os.path.dirname(ANALYTICS_DIR)
for p in (ANALYTICS_DIR, REPO_DIR):
    if p not in sys.path:
        sys.path.insert(0, p)

import benchmark
import dashboard


def make_apu_sweep_doc(hostname="mini-pc", timestamp="2026-12-04T12:00:00+01:00", scale=1.0):
    """Build a synthetic sweep v2 JSON fixture mimicking an APU SoC PPT system."""
    return {
        "meta": {
            "timestamp": timestamp,
            "hostname": hostname,
            "kernel": "7.3.6-zen",
            "ppd_version": "0.30",
            "cpu_count": 16,
            "ac_online": True,
            "gpu_power_sensors": {"card0": {"label": "PPT"}},
            "args": {
                "mode": "sweep",
                "reps": 1,
                "sweep_profile": "balanced",
                "sweep_caps": "auto",
                "sweep_gpu": ["auto", "low"],
            },
        },
        "calibration": {"rate_units_per_s": 15000.0, "work_units": 75000, "burst_units": 225},
        "cells": [
            {"rep": 0, "profile": "balanced", "condition": "nonlin", "settled": True},
            {"rep": 0, "profile": "balanced", "condition": "base", "settled": True},
        ],
        "runs": [
            {
                "rep": 0,
                "profile": "balanced",
                "condition": "nonlin",
                "workload": "idle",
                "elapsed_s": 30.0,
                "rapl_j": 150.0 * scale,
                "rapl_avg_w": 5.0 * scale,
                "amdgpu_avg_w_total": 5.1 * scale,
                "bat_avg_w": 8.0 * scale,
                "bat_j": 240.0 * scale,
                "fan_rpm_max_any": 0,
                "temp_start_c": 42.0,
                "temp_max_c": 42.5,
                "state_before": {"scaling_max_freq": ["1100000"], "boost": ["0"]},
                "state_after": {"scaling_max_freq": ["1100000"], "boost": ["0"]},
            },
            {
                "rep": 0,
                "profile": "balanced",
                "condition": "base",
                "workload": "st",
                "elapsed_s": 6.5,
                "duration_s": 6.5,
                "workers": 1,
                "units_per_worker": 75000,
                "rapl_j": 85.0 * scale,
                "rapl_avg_w": 13.1 * scale,
                "amdgpu_avg_w_total": 12.8 * scale,
                "freq_mean_mhz": 3100.0,
                "freq_peak_core_mean_mhz": 3300.0,
                "fan_rpm_max_any": 1100,
                "temp_start_c": 42.0,
                "temp_max_c": 52.0,
                "state_before": {"scaling_max_freq": ["3300000"], "boost": ["0"]},
                "state_after": {"scaling_max_freq": ["3300000"], "boost": ["0"]},
            },
            {
                "rep": 0,
                "profile": "balanced",
                "condition": "base",
                "workload": "mt",
                "elapsed_s": 10.0,
                "duration_s": 10.0,
                "workers": 16,
                "units_per_worker": 75000,
                "rapl_j": 280.0 * scale,
                "rapl_avg_w": 28.0 * scale,
                "amdgpu_avg_w_total": 26.0 * scale,
                "freq_mean_mhz": 3000.0,
                "freq_peak_core_mean_mhz": 3300.0,
                "fan_rpm_max_any": 2100,
                "temp_start_c": 43.0,
                "temp_max_c": 68.0,
                "state_before": {"scaling_max_freq": ["3300000"], "boost": ["0"]},
                "state_after": {"scaling_max_freq": ["3300000"], "boost": ["0"]},
            },
        ],
        "warnings": [],
    }


def make_dgpu_ab_doc(hostname="desktop-gpu", timestamp="2026-12-04T12:05:00+01:00"):
    """Build a synthetic A/B fixture representing a CPU + independent discrete GPU."""
    return {
        "meta": {
            "timestamp": timestamp,
            "hostname": hostname,
            "kernel": "7.3.6-zen",
            "ppd_version": "0.30",
            "cpu_count": 16,
            "ac_online": True,
            "gpu_power_sensors": {"card0": {"label": "PPT"}},
            "args": {"mode": "ab", "reps": 1, "profiles": ["power-saver", "performance"]},
        },
        "calibration": {"rate_units_per_s": 12000.0, "work_units": 60000, "burst_units": 180},
        "cells": [
            {"rep": 0, "profile": "power-saver", "condition": "tuner_on", "settled": True},
            {"rep": 0, "profile": "performance", "condition": "tuner_off", "settled": True},
        ],
        "runs": [
            {
                "rep": 0,
                "profile": "power-saver",
                "condition": "tuner_on",
                "workload": "idle",
                "elapsed_s": 30.0,
                "rapl_j": 600.0,
                "rapl_avg_w": 20.0,
                "amdgpu_avg_w_total": 28.0,
                "state_before": {"scaling_max_freq": ["2500000"], "boost": ["0"]},
                "state_after": {"scaling_max_freq": ["2500000"], "boost": ["0"]},
            },
            {
                "rep": 0,
                "profile": "performance",
                "condition": "tuner_off",
                "workload": "mt",
                "elapsed_s": 8.0,
                "duration_s": 8.0,
                "workers": 16,
                "units_per_worker": 60000,
                "rapl_j": 640.0,
                "rapl_avg_w": 80.0,
                "amdgpu_avg_w_total": 28.5,
                "state_before": {"scaling_max_freq": ["4400000"], "boost": ["1"]},
                "state_after": {"scaling_max_freq": ["4400000"], "boost": ["1"]},
            },
        ],
        "warnings": [],
    }


def make_current_doc(hostname="laptop", timestamp="2026-12-04T12:10:00+01:00"):
    """Build a minimal synthetic 'current' mode fixture without explicit bat_j."""
    return {
        "meta": {"timestamp": timestamp, "hostname": hostname, "args": {"mode": "current"}},
        "calibration": {"rate_units_per_s": 8000.0, "work_units": 4000, "burst_units": 120},
        "cells": [{"rep": 0, "profile": "balanced", "condition": "current", "settled": True}],
        "runs": [
            {
                "rep": 0,
                "profile": "balanced",
                "condition": "current",
                "workload": "idle",
                "elapsed_s": 2.0,
                "bat_avg_w": 11.5,
                "state_before": {"scaling_max_freq": ["2500000"]},
                "state_after": {"scaling_max_freq": ["2500000"]},
            }
        ],
        "warnings": [],
    }


class DashboardTests(unittest.TestCase):
    """Test schema normalization, discovery, archiving, merging, and HTML targets."""

    def test_schema_compaction_and_soc_detection(self):
        sweep_compact = dashboard.compact_dataset(make_apu_sweep_doc(), "benchmark-mini-sweep.json")
        self.assertTrue(sweep_compact["meta"]["gpu_is_soc"])
        self.assertEqual(sweep_compact["meta"]["mode"], "sweep")
        self.assertEqual(len(sweep_compact["runs"]), 3)

        dgpu_compact = dashboard.compact_dataset(make_dgpu_ab_doc(), "benchmark-desktop-ab.json")
        self.assertFalse(dgpu_compact["meta"]["gpu_is_soc"])
        self.assertEqual(dgpu_compact["meta"]["mode"], "ab")

        cur_compact = dashboard.compact_dataset(make_current_doc(), "benchmark-cur.json")
        self.assertEqual(cur_compact["runs"][0][7], 23.0)

    def test_default_discovery_scans_runs_dir_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            parent_dir = os.path.join(tmp, "repo")
            runs_dir = os.path.join(parent_dir, "analytics", "runs")
            sub_dir = os.path.join(runs_dir, "mini-pc-20261204")
            os.makedirs(sub_dir)

            f_parent = os.path.join(parent_dir, "benchmark-Arch-ignored.json")
            f_log = os.path.join(runs_dir, "benchmark.log")
            f_sh = os.path.join(sub_dir, "sweep-runner.sh")
            f_hidden = os.path.join(sub_dir, ".hidden.json")
            f_cpu = os.path.join(sub_dir, "cpu-sweep.json")
            f_gpu = os.path.join(sub_dir, "gpu-sweep.json")
            for path in (f_parent, f_hidden, f_cpu, f_gpu):
                with open(path, "w", encoding="utf-8") as f:
                    json.dump(make_apu_sweep_doc(), f)
            for path in (f_log, f_sh):
                with open(path, "w", encoding="utf-8") as f:
                    f.write("non-json artifact\n")

            found = dashboard.discover_input_files([], runs_dir=runs_dir)
            self.assertEqual([os.path.realpath(p) for p in found], [
                os.path.realpath(f_cpu),
                os.path.realpath(f_gpu),
            ])
            loaded = dashboard.load_datasets(found, runs_dir=runs_dir)
            self.assertEqual([d["filename"] for d in loaded], [
                "mini-pc-20261204/cpu-sweep.json",
                "mini-pc-20261204/gpu-sweep.json",
            ])

    def test_gpu_sweep_soc_detection_and_host_reconciliation(self):
        arch_gpu_only = {
            "meta": {
                "timestamp": "2026-12-04T12:55:00+01:00",
                "hostname": "Arch",
                "gpu_power_sensors": {"card1": {"label": "PPT"}},
                "args": {"mode": "sweep"},
            },
            "calibration": {"rate_units_per_s": 10000.0, "work_units": 50000, "burst_units": 150},
            "cells": [],
            "runs": [
                {"rep": 0, "profile": "power-saver", "condition": "base+gpu:auto", "workload": "idle", "elapsed_s": 30.0, "rapl_avg_w": 1.19, "amdgpu_avg_w_total": 4.70},
                {"rep": 0, "profile": "power-saver", "condition": "base+gpu:auto", "workload": "burst", "elapsed_s": 15.0, "rapl_avg_w": 4.08, "amdgpu_avg_w_total": 5.36},
            ],
            "warnings": [],
        }
        um690_gpu_only = {
            "meta": {
                "timestamp": "2026-12-04T11:50:00+01:00",
                "hostname": "fabo-um690",
                "gpu_power_sensors": {"card0": {"label": "PPT"}},
                "args": {"mode": "sweep"},
            },
            "calibration": {"rate_units_per_s": 10000.0, "work_units": 50000, "burst_units": 150},
            "cells": [],
            "runs": [
                {"rep": 0, "profile": "power-saver", "condition": "base+gpu:auto", "workload": "idle", "elapsed_s": 30.0, "rapl_avg_w": 3.13, "amdgpu_avg_w_total": 3.90},
                {"rep": 0, "profile": "power-saver", "condition": "base+gpu:auto", "workload": "burst", "elapsed_s": 15.0, "rapl_avg_w": 4.55, "amdgpu_avg_w_total": 4.76},
            ],
            "warnings": [],
        }
        ds_arch_gpu = dashboard.compact_dataset(arch_gpu_only, "gpu-sweep.json")
        self.assertTrue(ds_arch_gpu["meta"]["gpu_is_soc"])
        self.assertEqual(ds_arch_gpu["meta"]["gpu_is_soc_confidence"], "low")

        ds_um690_gpu = dashboard.compact_dataset(um690_gpu_only, "gpu-sweep.json")
        self.assertTrue(ds_um690_gpu["meta"]["gpu_is_soc"])
        self.assertEqual(ds_um690_gpu["meta"]["gpu_is_soc_confidence"], "medium")

        dgpu_mt = dashboard.compact_dataset(make_dgpu_ab_doc(hostname="garuda"), "cpu-sweep.json")
        self.assertEqual(dgpu_mt["meta"]["gpu_is_soc_confidence"], "high")
        self.assertFalse(dgpu_mt["meta"]["gpu_is_soc"])

        garuda_gpu_only = {
            "meta": {
                "timestamp": "2026-12-04T11:52:00+01:00",
                "hostname": "garuda",
                "gpu_power_sensors": {"card1": {"label": "PPT"}},
                "args": {"mode": "sweep"},
            },
            "calibration": {"rate_units_per_s": 10000.0, "work_units": 50000, "burst_units": 150},
            "cells": [],
            "runs": [
                {"rep": 0, "profile": "power-saver", "condition": "base+gpu:auto", "workload": "idle", "elapsed_s": 30.0, "rapl_avg_w": 23.18, "amdgpu_avg_w_total": 36.02},
                {"rep": 0, "profile": "power-saver", "condition": "base+gpu:auto", "workload": "burst", "elapsed_s": 15.0, "rapl_avg_w": 23.83, "amdgpu_avg_w_total": 37.00},
            ],
            "warnings": [],
        }
        ds_garuda_gpu = dashboard.compact_dataset(garuda_gpu_only, "gpu-sweep.json")
        apu_mt = dashboard.compact_dataset(make_apu_sweep_doc(hostname="Arch"), "cpu-sweep.json")

        manual_ds = dashboard.compact_dataset(garuda_gpu_only, "manual.json")
        manual_ds["meta"]["hostname"] = "Arch"
        manual_ds["meta"]["gpu_is_soc"] = False
        manual_ds["meta"]["gpu_is_soc_confidence"] = "manual"

        reconciled = dashboard.reconcile_host_gpu_models([ds_arch_gpu, apu_mt, ds_garuda_gpu, dgpu_mt, manual_ds])
        self.assertEqual(reconciled[0]["meta"]["gpu_is_soc_confidence"], "inherited")
        self.assertTrue(reconciled[0]["meta"]["gpu_is_soc"])
        self.assertEqual(reconciled[2]["meta"]["gpu_is_soc_confidence"], "inherited")
        self.assertFalse(reconciled[2]["meta"]["gpu_is_soc"])
        self.assertEqual(reconciled[4]["meta"]["gpu_is_soc_confidence"], "manual")
        self.assertFalse(reconciled[4]["meta"]["gpu_is_soc"])

    def test_render_targets_and_dom_timestamp(self):
        ds = [dashboard.compact_dataset(make_apu_sweep_doc(), "benchmark-mini-sweep.json")]
        ts = datetime.datetime(2026, 12, 4, 14, 15, 16, tzinfo=datetime.timezone(datetime.timedelta(hours=1)))

        art_html = dashboard.render_html(ds, target="artifact", title="Artifact Title", generated_at=ts)
        self.assertIn('data-generated-at="2026-12-04T14:15:16+01:00"', art_html)
        self.assertIn('<meta name="generated-at" content="2026-12-04T14:15:16+01:00" />', art_html)
        self.assertIn('id="generated-at-badge"', art_html)
        self.assertIn('id="sidebar"', art_html)
        self.assertIn('id="nav-pages"', art_html)
        self.assertIn('id="run-tree"', art_html)
        self.assertIn('id="glossary-modal"', art_html)
        self.assertIn("2026-12-04 14:15:16", art_html)
        self.assertIn("https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js", art_html)
        self.assertNotIn(":root", art_html)
        self.assertNotIn("var(--vscode-", art_html)
        self.assertNotIn("var(--app-", art_html)
        self.assertNotIn('id="theme-toggle-btn"', art_html)
        self.assertIsNone(re.search(r"\b(?:bg|text)-(?:slate|gray|zinc|white|black)\b", art_html))
        self.assertIsNone(re.search(r'font-size="(?:[0-9]|1[01])"', art_html))

        brw_html = dashboard.render_html(ds, target="browser", title="Browser Title", generated_at=ts)
        self.assertIn(":root", brw_html)
        self.assertIn('data-theme="dark"', brw_html)
        self.assertIn('id="theme-toggle-btn"', brw_html)
        self.assertIn('id="sidebar"', brw_html)
        self.assertIn('id="glossary-modal"', brw_html)

    def test_cli_archive_policies_and_merge(self):
        with tempfile.TemporaryDirectory() as tmp:
            j1 = os.path.join(tmp, "benchmark-mini-1.json")
            j2 = os.path.join(tmp, "benchmark-desktop-2.json")
            bad = os.path.join(tmp, "benchmark-corrupt.json")
            out_html = os.path.join(tmp, "dashboard.html")
            rep_dir = os.path.join(tmp, "reports")

            with open(j1, "w", encoding="utf-8") as f:
                json.dump(make_apu_sweep_doc(), f)
            with open(j2, "w", encoding="utf-8") as f:
                json.dump(make_dgpu_ab_doc(), f)
            with open(bad, "w", encoding="utf-8") as f:
                f.write("{corrupt")

            # Empty/corrupt failure without --allow-empty
            self.assertEqual(dashboard.main([bad, "--out", out_html]), 2)
            # Empty shell succeeds with --allow-empty
            self.assertEqual(dashboard.main(["--allow-empty", bad, "--out", out_html]), 0)

            # Seed initial report with known old timestamp to test archive naming and collisions
            ts_old = datetime.datetime(2026, 12, 4, 9, 30, 0, tzinfo=datetime.timezone.utc)
            ds1 = [dashboard.compact_dataset(make_apu_sweep_doc(), j1)]
            dashboard.atomic_write_text(
                out_html,
                dashboard.render_html(ds1, target="browser", title="T", generated_at=ts_old),
            )

            # Rebuild with identical data and on-data-change -> no archive created
            rc = dashboard.main([j1, "--out", out_html, "--archive-dir", rep_dir, "--archive-policy", "on-data-change"])
            self.assertEqual(rc, 0)
            self.assertFalse(os.path.exists(rep_dir))

            # Merge new dataset -> data changed -> previous report archived using its DOM timestamp
            # Re-stamp current report first with deterministic timestamp to verify exact archive filename
            dashboard.atomic_write_text(
                out_html,
                dashboard.render_html(ds1, target="browser", title="T", generated_at=ts_old),
            )
            rc = dashboard.main([j2, "--out", out_html, "--archive-dir", rep_dir, "--merge-existing"])
            self.assertEqual(rc, 0)
            expected_archive = os.path.join(rep_dir, "dashboard-20261204-093000.html")
            self.assertTrue(os.path.exists(expected_archive))

            merged_datasets = dashboard.extract_datasets_from_html(out_html)
            self.assertEqual([d["filename"] for d in merged_datasets], [
                "benchmark-mini-1.json",
                "benchmark-desktop-2.json",
            ])

            # Same timestamp archive collision under --archive-policy always -> creates -1 suffix
            dashboard.atomic_write_text(
                out_html,
                dashboard.render_html(merged_datasets, target="browser", title="T", generated_at=ts_old),
            )
            rc = dashboard.main([j2, "--out", out_html, "--archive-dir", rep_dir, "--merge-existing", "--archive-policy", "always"])
            self.assertEqual(rc, 0)
            self.assertTrue(os.path.exists(os.path.join(rep_dir, "dashboard-20261204-093000-1.html")))

            # Deduplication when positional HTML and updated matching JSON are passed together
            with open(j1, "w", encoding="utf-8") as f:
                json.dump(make_apu_sweep_doc(scale=2.0), f)
            rc = dashboard.main([out_html, j1, "--out", out_html, "--archive-policy", "never"])
            self.assertEqual(rc, 0)
            deduped = dashboard.extract_datasets_from_html(out_html)
            self.assertEqual(len(deduped), 2)
            j1_ds = next(d for d in deduped if d["filename"] == "benchmark-mini-1.json")
            self.assertEqual(j1_ds["runs"][0][3], 300.0)

    def test_benchmark_default_out_filename(self):
        with mock.patch("benchmark.socket.gethostname", return_value="Arch"):
            self.assertEqual(
                benchmark.default_out_filename(
                    types.SimpleNamespace(mode="ab", sweep_caps="auto", sweep_gpu=["auto"]),
                    "20261204-133000",
                ),
                "20261204-133000-Arch-ab.json",
            )
            self.assertEqual(
                benchmark.default_out_filename(
                    types.SimpleNamespace(mode="sweep", sweep_caps="auto", sweep_gpu=["auto"]),
                    "20261204-133000",
                ),
                "20261204-133000-Arch-cpu-sweep.json",
            )
            self.assertEqual(
                benchmark.default_out_filename(
                    types.SimpleNamespace(mode="sweep", sweep_caps="base", sweep_gpu=["auto", "low"]),
                    "20261204-133000",
                ),
                "20261204-133000-Arch-gpu-sweep.json",
            )
            self.assertEqual(
                benchmark.default_out_filename(
                    types.SimpleNamespace(mode="sweep", sweep_caps="auto", sweep_gpu=["auto", "low"]),
                    "20261204-133000",
                ),
                "20261204-133000-Arch-sweep.json",
            )
            self.assertEqual(
                benchmark.default_out_filename(
                    types.SimpleNamespace(mode="current", sweep_caps="auto", sweep_gpu=["auto"]),
                    "20261204-133000",
                ),
                "20261204-133000-Arch-current.json",
            )

    def test_ec_lag_bat_j_rejected(self):
        doc = make_apu_sweep_doc()
        doc["runs"] = [
            {
                "rep": 0,
                "profile": "balanced",
                "condition": "boost",
                "workload": "mt",
                "elapsed_s": 5.3,
                "rapl_j": 155.0,
                "rapl_avg_w": 29.2,
                "bat_avg_w": 9.8,
                "bat_j": 52.0,
                "state_before": {"scaling_max_freq": ["5134889"], "boost": ["1"]},
                "state_after": {"scaling_max_freq": ["5134889"], "boost": ["1"]},
            },
            {
                "rep": 0,
                "profile": "balanced",
                "condition": "base",
                "workload": "burst",
                "elapsed_s": 30.0,
                "rapl_j": 100.0,
                "rapl_avg_w": 3.33,
                "bat_avg_w": 6.5,
                "bat_j": 195.0,
                "state_before": {"scaling_max_freq": ["3301000"], "boost": ["0"]},
                "state_after": {"scaling_max_freq": ["3301000"], "boost": ["0"]},
            },
        ]
        compact = dashboard.compact_dataset(doc, "20261204-122612-Arch-cpu-sweep.json")
        self.assertIsNone(compact["runs"][0][7])
        self.assertEqual(compact["runs"][1][7], 195.0)
        self.assertTrue(any("Battery EC lag" in w for w in compact["warnings"]))

    def test_st_mt_only_soc_detection(self):
        apu_st_mt = make_apu_sweep_doc(hostname="Arch")
        apu_st_mt["runs"] = [r for r in apu_st_mt["runs"] if r.get("workload") in ("st", "mt")]
        ds_apu = dashboard.compact_dataset(apu_st_mt, "20261204-190020-Arch-cpu-sweep.json")
        self.assertTrue(ds_apu["meta"]["gpu_is_soc"])
        self.assertEqual(ds_apu["meta"]["gpu_is_soc_confidence"], "high")

        dgpu_st_mt = {
            "meta": {
                "timestamp": "2026-12-04T18:44:59+01:00",
                "hostname": "garuda",
                "gpu_power_sensors": {"card1": {"label": "PPT"}},
                "args": {"mode": "sweep", "sweep_profile": "performance", "workloads": ["st", "mt"]},
            },
            "calibration": {"rate_units_per_s": 12000.0, "work_units": 60000, "burst_units": 180},
            "cells": [],
            "runs": [
                {"rep": 0, "profile": "performance", "condition": "base", "workload": "st", "elapsed_s": 6.1, "rapl_avg_w": 23.7, "amdgpu_avg_w_total": 27.0},
                {"rep": 0, "profile": "performance", "condition": "boost", "workload": "mt", "elapsed_s": 7.8, "rapl_avg_w": 87.5, "amdgpu_avg_w_total": 27.0},
            ],
            "warnings": [],
        }
        ds_dgpu = dashboard.compact_dataset(dgpu_st_mt, "20261204-184459-garuda-cpu-sweep.json")
        self.assertFalse(ds_dgpu["meta"]["gpu_is_soc"])
        self.assertEqual(ds_dgpu["meta"]["gpu_is_soc_confidence"], "high")


if __name__ == "__main__":
    unittest.main()
