"""Unit tests for power-saver-tuner using an isolated fake sysfs tree."""

from contextlib import redirect_stdout
import importlib.util
import io
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.dont_write_bytecode = True

PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TUNER_PATH = os.path.join(PROJECT_DIR, "power-saver-tuner.py")


def _load_tuner_module():
    spec = importlib.util.spec_from_file_location("power_saver_tuner", TUNER_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


tuner = _load_tuner_module()


class FakeSysfs:
    """Temporary fake sysfs tree modeling cpufreq policies, ACPI CPPC, and DRM GPUs."""

    def __init__(self, *, extra_amdgpu: bool = False) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = self._tmp.name
        self.sysfs = tuner.SysfsPaths(root=self.root)

        self.nominal_mhz = 3301
        self.min_khz = 419000
        self.nonlin_khz = 1100334
        self.turbo_khz = 5134889

        self._write(self.sysfs.global_boost_path, "1")
        for idx in range(4):
            pdir = os.path.join(self.root, "devices", "system", "cpu", "cpufreq", f"policy{idx}")
            self._write(os.path.join(pdir, "boost"), "1")
            self._write(os.path.join(pdir, "cpuinfo_min_freq"), str(self.min_khz))
            self._write(os.path.join(pdir, "cpuinfo_max_freq"), str(self.turbo_khz))
            self._write(os.path.join(pdir, "amd_pstate_max_freq"), str(self.turbo_khz))
            self._write(os.path.join(pdir, "amd_pstate_lowest_nonlinear_freq"), str(self.nonlin_khz))
            self._write(os.path.join(pdir, "scaling_min_freq"), str(self.nonlin_khz))
            self._write(os.path.join(pdir, "scaling_max_freq"), str(self.turbo_khz))
            self._write(os.path.join(pdir, "related_cpus"), str(idx))
            self._write(self.sysfs.cpu_acpi_nominal_path(idx), str(self.nominal_mhz))

        # Non-amdgpu DRM card (must always be ignored by AMDGPU logic).
        card0 = os.path.join(self.root, "class", "drm", "card0", "device")
        self._write(os.path.join(card0, "uevent"), "DRIVER=simple-framebuffer\n")
        self._write(os.path.join(card0, "power_dpm_force_performance_level"), "auto")

        # Primary AMDGPU DRM card.
        self.card1 = os.path.join(self.root, "class", "drm", "card1", "device")
        self._write(
            os.path.join(self.card1, "uevent"),
            "DRIVER=amdgpu\nPCI_SLOT_NAME=0000:03:00.0\n",
        )
        self._write(os.path.join(self.card1, "power_dpm_force_performance_level"), "auto")
        self._write(os.path.join(self.card1, "pp_dpm_sclk"), "0: 800Mhz *\n1: 2700Mhz\n")
        self._write(os.path.join(self.card1, "pp_dpm_mclk"), "0: 1000Mhz *\n1: 2800Mhz\n")

        self.card2 = None
        if extra_amdgpu:
            self.card2 = os.path.join(self.root, "class", "drm", "card2", "device")
            self._write(
                os.path.join(self.card2, "uevent"),
                "DRIVER=amdgpu\nPCI_SLOT_NAME=0000:08:00.0\n",
            )
            self._write(os.path.join(self.card2, "power_dpm_force_performance_level"), "auto")
            self._write(os.path.join(self.card2, "pp_dpm_sclk"), "0: 500Mhz *\n1: 2520Mhz\n")

    def _write(self, path: str, content: str) -> None:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(content + "\n")

    def read(self, path: str) -> str:
        with open(path, "r") as f:
            return f.read().strip()

    def policy_path(self, idx: int, attr: str) -> str:
        return os.path.join(self.root, "devices", "system", "cpu", "cpufreq", f"policy{idx}", attr)

    def simulate_boost_state(self, enabled: bool) -> None:
        """Mimic kernel behavior where policy boost=0 caps cpuinfo_max_freq at nominal."""
        max_freq = self.turbo_khz if enabled else self.nominal_mhz * 1000
        val = "1" if enabled else "0"
        for idx in range(4):
            self._write(self.policy_path(idx, "boost"), val)
            self._write(self.policy_path(idx, "cpuinfo_max_freq"), str(max_freq))

    def close(self) -> None:
        self._tmp.cleanup()


def _write_conf(directory: str, body: str, name: str = "test.conf") -> str:
    path = os.path.join(directory, name)
    with open(path, "w") as f:
        f.write(body)
    return path


class TunerTests(unittest.TestCase):
    """Test configuration validation, hardware planning/execution, GPU state, and restore."""

    def test_repo_presets_are_valid(self) -> None:
        for fname in ("laptop.conf", "desktop.conf", "mini-pc.conf", "example.conf"):
            path = os.path.join(PROJECT_DIR, "configs", fname)
            cfg = tuner.load_config(path)
            self.assertEqual(cfg.source, path)
            self.assertEqual(set(cfg.profiles.keys()), set(tuner.VALID_PROFILES))

    def test_fail_closed_validation_and_units(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            good = _write_conf(
                tmp,
                "\n".join(
                    [
                        "LIMIT_FREQ_POWER_SAVER=2.2GHz",
                        "LIMIT_FREQ_BALANCED=2800MHz",
                        "LIMIT_FREQ_PERFORMANCE=4600000kHz",
                        "DISABLE_BOOST_POWER_SAVER=keep",
                        "DISABLE_BOOST_BALANCED=yes",
                        "DISABLE_BOOST_PERFORMANCE=no",
                        "GPU_PERF_LEVEL_POWER_SAVER=manual",
                        "GPU_SCLK_LIMIT_POWER_SAVER=0   1",
                        "GPU_DEVICE_FILTER=0000:03:00.0",
                    ]
                ),
            )
            cfg = tuner.load_config(good)
            self.assertEqual(cfg.profiles["power-saver"].limit_freq.value, 2_200_000)
            self.assertEqual(cfg.profiles["balanced"].limit_freq.value, 2_800_000)
            self.assertEqual(cfg.profiles["performance"].limit_freq.value, 4_600_000)
            self.assertEqual(cfg.profiles["power-saver"].gpu_sclk_limit, "0 1")
            self.assertEqual(cfg.gpu_device_filter, "0000:03:00.0")

            invalid_cases = [
                ("bare_mhz", "LIMIT_FREQ_BALANCED=2800\n"),
                ("unit_too_low", "LIMIT_FREQ_BALANCED=50MHz\n"),
                ("fractional_khz", "LIMIT_FREQ_BALANCED=2800.5kHz\n"),
                ("typo_boost", "DISABLE_BOOST_POWER_SAVER=yse\n"),
                ("unknown_key", "BOGUS_KEY=1\n"),
                ("missing_equals", "LIMIT_FREQ_BALANCED 2800000\n"),
                ("empty_value", "LIMIT_FREQ_BALANCED=\n"),
                ("ratio_zero", "LIMIT_FREQ_BALANCED=ratio:0\n"),
                ("ratio_gt_one", "LIMIT_FREQ_BALANCED=ratio:1.2\n"),
                ("ratio_nan", "LIMIT_FREQ_BALANCED=ratio:nan\n"),
                ("ratio_bad", "LIMIT_FREQ_BALANCED=ratio:abc\n"),
                ("bad_gpu_mask", "GPU_SCLK_LIMIT_POWER_SAVER=0 low\n"),
                (
                    "contradictory_gpu",
                    "GPU_PERF_LEVEL_POWER_SAVER=low\nGPU_SCLK_LIMIT_POWER_SAVER=0 1\n",
                ),
                ("bad_gpu_filter", "GPU_DEVICE_FILTER=nv0\n"),
            ]
            for label, content in invalid_cases:
                with self.subTest(case=label):
                    bad_path = _write_conf(tmp, content, name=f"{label}.conf")
                    with self.assertRaises(tuner.ConfigError):
                        tuner.load_config(bad_path)

    def test_boost_before_freq_and_ratio_uses_pstate_max(self) -> None:
        fake = FakeSysfs()
        self.addCleanup(fake.close)
        fake.simulate_boost_state(False)  # cpuinfo_max_freq starts at 3301000

        with tempfile.TemporaryDirectory() as tmp:
            conf_path = _write_conf(
                tmp,
                "\n".join(
                    [
                        "DISABLE_BOOST_BALANCED=yes",
                        "LIMIT_FREQ_BALANCED=ratio:0.5",
                        "DISABLE_BOOST_POWER_SAVER=yes",
                        "LIMIT_FREQ_POWER_SAVER=auto",
                        "DISABLE_BOOST_PERFORMANCE=no",
                        "LIMIT_FREQ_PERFORMANCE=4600000",
                    ]
                ),
            )
            cfg = tuner.load_config(conf_path)

            # ratio:0.5 must use amd_pstate_max_freq (5134889), not nominal cpuinfo_max_freq (3301000).
            tuner.apply_profile_settings("balanced", cfg, fake.sysfs)
            expected_ratio_freq = int(fake.turbo_khz * 0.5)  # 2567444
            for idx in range(4):
                self.assertEqual(fake.read(fake.policy_path(idx, "scaling_max_freq")), str(expected_ratio_freq))

            # auto in power-saver uses 70% of nominal (3301000 * 0.7 = 2310700).
            tuner.apply_profile_settings("power-saver", cfg, fake.sysfs)
            self.assertEqual(fake.read(fake.policy_path(0, "scaling_max_freq")), str(int(3301000 * 0.7)))

            # Verify ordering: Phase 1 sets boost BEFORE Phase 2 writes scaling_max_freq.
            events: list[str] = []
            orig_write = tuner.write_sysfs_idempotent

            def recording_write(path: str, value, dry_run: bool = False, *, check_current: bool = True):
                if path.endswith("/boost") and "policy0" in path:
                    events.append(f"boost={value}")
                    if str(value) == "1":
                        fake._write(fake.policy_path(0, "cpuinfo_max_freq"), str(fake.turbo_khz))
                elif path.endswith("/scaling_max_freq") and "policy0" in path:
                    events.append(f"max={value}")
                return orig_write(path, value, dry_run=dry_run, check_current=check_current)

            with mock.patch.object(tuner, "write_sysfs_idempotent", side_effect=recording_write):
                tuner.apply_profile_settings("performance", cfg, fake.sysfs)

            self.assertEqual(events, ["boost=1", "max=4600000"])
            self.assertEqual(fake.read(fake.policy_path(0, "scaling_max_freq")), "4600000")

    def test_floor_guard_nonlin_base_and_dry_run_boost_prediction(self) -> None:
        fake = FakeSysfs()
        self.addCleanup(fake.close)

        with tempfile.TemporaryDirectory() as tmp:
            # Lowering target below scaling_min_freq must drop scaling_min_freq first.
            fake._write(fake.policy_path(0, "scaling_min_freq"), "2500000")
            conf_path = _write_conf(
                tmp,
                "\n".join(
                    [
                        "DISABLE_BOOST_POWER_SAVER=yes",
                        "LIMIT_FREQ_POWER_SAVER=nonlin",
                        "DISABLE_BOOST_BALANCED=yes",
                        "LIMIT_FREQ_BALANCED=base",
                        "DISABLE_BOOST_PERFORMANCE=no",
                        "LIMIT_FREQ_PERFORMANCE=4600000",
                    ]
                ),
            )
            cfg = tuner.load_config(conf_path)
            tuner.apply_profile_settings("power-saver", cfg, fake.sysfs)
            self.assertEqual(fake.read(fake.policy_path(0, "scaling_min_freq")), str(fake.nonlin_khz))
            self.assertEqual(fake.read(fake.policy_path(0, "scaling_max_freq")), str(fake.nonlin_khz))

            tuner.apply_profile_settings("balanced", cfg, fake.sysfs)
            self.assertEqual(fake.read(fake.policy_path(0, "scaling_max_freq")), str(fake.nominal_mhz * 1000))

            # Simulate boost=0 active in hardware, then --dry-run --apply performance.
            # Dry-run must NOT falsely clamp 4600000 down to nominal 3301000!
            fake.simulate_boost_state(False)
            fake._write(fake.policy_path(0, "scaling_max_freq"), "2200000")
            out = io.StringIO()
            with redirect_stdout(out):
                tuner.apply_profile_settings("performance", cfg, fake.sysfs, dry_run=True)
            log_text = out.getvalue()
            self.assertIn("Would write '4600000'", log_text)
            self.assertNotIn("Clamped target CPU frequency", log_text)
            self.assertEqual(fake.read(fake.policy_path(0, "boost")), "0")
            self.assertEqual(fake.read(fake.policy_path(0, "scaling_max_freq")), "2200000")

    def test_idempotent_writes_and_unreadable_mask_reapply(self) -> None:
        fake = FakeSysfs()
        self.addCleanup(fake.close)

        with tempfile.TemporaryDirectory() as tmp:
            conf_path = _write_conf(
                tmp,
                "\n".join(
                    [
                        "LIMIT_FREQ_POWER_SAVER=2200000",
                        "DISABLE_BOOST_POWER_SAVER=yes",
                        "GPU_PERF_LEVEL_POWER_SAVER=manual",
                        "GPU_SCLK_LIMIT_POWER_SAVER=0 1",
                    ]
                ),
            )
            cfg = tuner.load_config(conf_path)
            tuner.apply_profile_settings("power-saver", cfg, fake.sysfs)

            # Second identical apply: CPU scaling_max_freq shows 0 updated, while pp_dpm_sclk mask still writes.
            out = io.StringIO()
            with redirect_stdout(out):
                tuner.apply_profile_settings("power-saver", cfg, fake.sysfs)
            log_text = out.getvalue()
            self.assertIn("(0 updated, limit=2200000kHz)", log_text)
            self.assertIn("(0 updated).", log_text)
            self.assertIn("Set GPU sclk mask '0 1' on card1.", log_text)
            self.assertEqual(fake.read(os.path.join(fake.card1, "pp_dpm_sclk")), "0 1")

    def test_declarative_gpu_transitions_filter_and_revert(self) -> None:
        fake = FakeSysfs(extra_amdgpu=True)
        self.addCleanup(fake.close)

        with tempfile.TemporaryDirectory() as tmp:
            # 1) manual/low -> none transitions back to auto; card0 (simple-framebuffer) stays untouched.
            conf_path = _write_conf(
                tmp,
                "\n".join(
                    [
                        "GPU_PERF_LEVEL_POWER_SAVER=low",
                        "GPU_PERF_LEVEL_BALANCED=manual",
                        "GPU_SCLK_LIMIT_BALANCED=0",
                        "GPU_PERF_LEVEL_PERFORMANCE=none",
                        "GPU_DEVICE_FILTER=0000:03:00.0",
                    ]
                ),
            )
            cfg = tuner.load_config(conf_path)
            managed: set[str] = set()

            tuner.apply_profile_settings("power-saver", cfg, fake.sysfs, managed_gpu_cards=managed)
            self.assertEqual(fake.read(os.path.join(fake.card1, "power_dpm_force_performance_level")), "low")
            self.assertEqual(fake.read(os.path.join(fake.card2, "power_dpm_force_performance_level")), "auto")

            tuner.apply_profile_settings("performance", cfg, fake.sysfs, managed_gpu_cards=managed)
            self.assertEqual(fake.read(os.path.join(fake.card1, "power_dpm_force_performance_level")), "auto")

            tuner.apply_profile_settings("balanced", cfg, fake.sysfs, managed_gpu_cards=managed)
            self.assertEqual(fake.read(os.path.join(fake.card1, "power_dpm_force_performance_level")), "manual")

            tuner.apply_profile_settings("performance", cfg, fake.sysfs, managed_gpu_cards=managed)
            self.assertEqual(fake.read(os.path.join(fake.card1, "power_dpm_force_performance_level")), "auto")

            # 2) All-none config (like laptop.conf) never touches external GPU DPM state.
            fake._write(os.path.join(fake.card1, "power_dpm_force_performance_level"), "low")
            all_none_path = _write_conf(
                tmp,
                "\n".join(
                    [
                        "GPU_PERF_LEVEL_POWER_SAVER=none",
                        "GPU_PERF_LEVEL_BALANCED=none",
                        "GPU_PERF_LEVEL_PERFORMANCE=none",
                    ]
                ),
                name="all_none.conf",
            )
            all_none_cfg = tuner.load_config(all_none_path)
            tuner.apply_profile_settings("balanced", all_none_cfg, fake.sysfs)
            self.assertEqual(fake.read(os.path.join(fake.card1, "power_dpm_force_performance_level")), "low")

            # 2b) Profile with 'none' must NOT clobber an external 'high' state even if another profile uses 'low'.
            fake._write(os.path.join(fake.card1, "power_dpm_force_performance_level"), "high")
            fresh_managed: set[str] = set()
            tuner.apply_profile_settings("performance", cfg, fake.sysfs, managed_gpu_cards=fresh_managed)
            self.assertEqual(fake.read(os.path.join(fake.card1, "power_dpm_force_performance_level")), "high")

            # 3) Failed manual clock write reverts DPM level from 'manual' back to 'auto'.
            fake._write(os.path.join(fake.card1, "power_dpm_force_performance_level"), "auto")
            orig_write = tuner.write_sysfs_idempotent

            def fail_sclk_write(path: str, value, dry_run: bool = False, *, check_current: bool = True):
                if path.endswith("pp_dpm_sclk"):
                    return False, False
                return orig_write(path, value, dry_run=dry_run, check_current=check_current)

            with mock.patch.object(tuner, "write_sysfs_idempotent", side_effect=fail_sclk_write):
                ok = tuner.apply_profile_settings("balanced", cfg, fake.sysfs)
            self.assertFalse(ok)
            self.assertEqual(fake.read(os.path.join(fake.card1, "power_dpm_force_performance_level")), "auto")

    def test_coherent_restore_all_defaults(self) -> None:
        fake = FakeSysfs()
        self.addCleanup(fake.close)

        with tempfile.TemporaryDirectory() as tmp:
            # Config managing boost, NOT managing GPU.
            no_gpu_conf = _write_conf(
                tmp,
                "\n".join(
                    [
                        "DISABLE_BOOST_POWER_SAVER=keep",
                        "DISABLE_BOOST_BALANCED=yes",
                        "DISABLE_BOOST_PERFORMANCE=no",
                        "GPU_PERF_LEVEL_POWER_SAVER=none",
                        "GPU_PERF_LEVEL_BALANCED=none",
                        "GPU_PERF_LEVEL_PERFORMANCE=none",
                    ]
                ),
            )
            cfg = tuner.load_config(no_gpu_conf)
            fake._write(os.path.join(fake.card1, "power_dpm_force_performance_level"), "low")
            fake._write(fake.policy_path(0, "scaling_max_freq"), "2200000")
            fake.simulate_boost_state(False)

            # Stopping while PPD is in power-saver must lift user_policy.max to turbo before keeping boost=0,
            # and must not touch an unmanaged GPU.
            events: list[str] = []
            orig_write = tuner.write_sysfs_idempotent

            def track_power_saver_restore(path: str, value, dry_run: bool = False, *, check_current: bool = True):
                res = orig_write(path, value, dry_run=dry_run, check_current=check_current)
                if "policy0" in path and path.endswith("/boost"):
                    events.append(f"boost={value}")
                    new_max = fake.turbo_khz if str(value) == "1" else fake.nominal_mhz * 1000
                    fake._write(fake.policy_path(0, "cpuinfo_max_freq"), str(new_max))
                elif "policy0" in path and path.endswith("/scaling_max_freq"):
                    events.append(f"max={value}")
                return res

            with mock.patch.object(tuner, "write_sysfs_idempotent", side_effect=track_power_saver_restore):
                tuner.restore_all_defaults(cfg, fake.sysfs, active_profile="power-saver")

            self.assertEqual(events, ["boost=1", f"max={fake.turbo_khz}", "boost=0"])
            self.assertEqual(fake.read(fake.policy_path(0, "boost")), "0")
            self.assertEqual(fake.read(fake.policy_path(0, "scaling_max_freq")), str(fake.turbo_khz))
            self.assertEqual(fake.read(os.path.join(fake.card1, "power_dpm_force_performance_level")), "low")

            # Stopping while PPD is in balanced restores boost=1, while still not touching unmanaged GPU.
            fake.simulate_boost_state(False)

            def expand_on_boost(path: str, value, dry_run: bool = False, *, check_current: bool = True):
                res = orig_write(path, value, dry_run=dry_run, check_current=check_current)
                if path.endswith("/boost") and "policy0" in path and str(value) == "1":
                    fake._write(fake.policy_path(0, "cpuinfo_max_freq"), str(fake.turbo_khz))
                return res

            with mock.patch.object(tuner, "write_sysfs_idempotent", side_effect=expand_on_boost):
                tuner.restore_all_defaults(cfg, fake.sysfs, active_profile="balanced")

            self.assertEqual(fake.read(fake.policy_path(0, "boost")), "1")
            self.assertEqual(fake.read(fake.policy_path(0, "scaling_max_freq")), str(fake.turbo_khz))
            self.assertEqual(fake.read(os.path.join(fake.card1, "power_dpm_force_performance_level")), "low")

            # Config managing GPU must restore GPU DPM to auto.
            gpu_conf = _write_conf(tmp, "GPU_PERF_LEVEL_POWER_SAVER=low\n", name="gpu.conf")
            gpu_cfg = tuner.load_config(gpu_conf)
            tuner.restore_all_defaults(gpu_cfg, fake.sysfs, active_profile="power-saver")
            self.assertEqual(fake.read(os.path.join(fake.card1, "power_dpm_force_performance_level")), "auto")

    def test_reload_safe_lock_and_cli_validate(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            good = _write_conf(tmp, "LIMIT_FREQ_BALANCED=2800000\n", name="rel.conf")
            initial = tuner.load_config(good)

            # Corrupt the file and verify SIGHUP reload retains the previous valid config.
            _write_conf(tmp, "LIMIT_FREQ_BALANCED=2800\n", name="rel.conf")
            out = io.StringIO()
            with redirect_stdout(out):
                reloaded, ok = tuner._reload_config_safe(good, initial)
            self.assertFalse(ok)
            self.assertEqual(reloaded, initial)

            lock_file = os.path.join(tmp, "nested", "tuner.lock")
            with tuner.tuner_lock(dry_run=False, lock_path=lock_file):
                self.assertTrue(os.path.exists(lock_file))

            with redirect_stdout(io.StringIO()):
                rc_bad = tuner.main(["--validate-config", "--config", good])
            _write_conf(tmp, "LIMIT_FREQ_BALANCED=2800MHz\n", name="rel.conf")
            with redirect_stdout(io.StringIO()):
                rc_ok = tuner.main(["--validate-config", "--config", good])
            self.assertEqual(rc_bad, 2)
            self.assertEqual(rc_ok, 0)

            with mock.patch.object(os, "geteuid", return_value=1000):
                with redirect_stdout(io.StringIO()):
                    rc_nonroot = tuner.main(["--config", good, "--apply", "power-saver"])
                self.assertEqual(rc_nonroot, 1)

    def test_get_current_profile_parsing_and_errors(self) -> None:
        json_ok = subprocess.CompletedProcess(
            ["busctl"], 0, stdout='{"type":"s","data":"power-saver"}\n', stderr=""
        )
        with mock.patch.object(subprocess, "run", return_value=json_ok):
            self.assertEqual(tuner.get_current_profile(), "power-saver")

        fallback_ok = subprocess.CompletedProcess(["busctl"], 0, stdout='s "balanced"\n', stderr="")
        with mock.patch.object(subprocess, "run", return_value=fallback_ok):
            self.assertEqual(tuner.get_current_profile(), "balanced")

        for json_non_dict in ("null\n", "[]\n", "123\n"):
            with self.subTest(payload=json_non_dict.strip()):
                non_dict_res = subprocess.CompletedProcess(["busctl"], 0, stdout=json_non_dict, stderr="")
                with mock.patch.object(subprocess, "run", return_value=non_dict_res):
                    self.assertIsNone(tuner.get_current_profile())

        for exc in (
            subprocess.TimeoutExpired(["busctl"], 10.0),
            subprocess.CalledProcessError(1, ["busctl"]),
            FileNotFoundError("busctl"),
        ):
            with self.subTest(exc=type(exc).__name__):
                with mock.patch.object(subprocess, "run", side_effect=exc), redirect_stdout(io.StringIO()):
                    self.assertIsNone(tuner.get_current_profile())

    def test_tuner_lock_runtime_binding_and_permission_fallback(self) -> None:
        fake = FakeSysfs()
        self.addCleanup(fake.close)

        with tempfile.TemporaryDirectory() as tmp:
            ro_dir = os.path.join(tmp, "ro_run")
            os.makedirs(ro_dir, exist_ok=True)
            fallback_dir = os.path.join(tmp, "xdg_runtime")
            os.makedirs(fallback_dir, exist_ok=True)

            unwritable_default = os.path.join(ro_dir, "tuner.lock")
            expected_fallback = os.path.join(fallback_dir, f"power-saver-tuner-{os.geteuid()}.lock")

            os.chmod(ro_dir, 0o555)
            try:
                with mock.patch.object(tuner, "RUN_LOCK_PATH", unwritable_default), \
                     mock.patch.dict(os.environ, {"XDG_RUNTIME_DIR": fallback_dir}):
                    with tuner.tuner_lock(dry_run=False):
                        self.assertTrue(os.path.exists(expected_fallback))

                with self.assertRaises(OSError):
                    with tuner.tuner_lock(dry_run=False, lock_path=unwritable_default):
                        pass
            finally:
                os.chmod(ro_dir, 0o700)

            orig_cwd = os.getcwd()
            os.chdir(tmp)
            try:
                with tuner.tuner_lock(dry_run=False, lock_path="relative-tuner.lock"):
                    self.assertTrue(os.path.exists(os.path.join(tmp, "relative-tuner.lock")))
            finally:
                os.chdir(orig_cwd)

            # reapply_current_profile must reject unsupported profiles without touching applied_profile_out.
            cfg = tuner.load_config(os.path.join(PROJECT_DIR, "configs", "laptop.conf"))
            out_prof: list[str] = []
            with mock.patch.object(tuner, "get_current_profile", return_value="bogus-profile"), \
                 mock.patch.object(tuner, "apply_profile_settings") as mock_apply, \
                 redirect_stdout(io.StringIO()):
                ok = tuner.reapply_current_profile(cfg, fake.sysfs, retries=1, applied_profile_out=out_prof)
            self.assertFalse(ok)
            self.assertEqual(out_prof, [])
            mock_apply.assert_not_called()

    def test_run_daemon_events_sighup_sigterm_and_eof(self) -> None:
        old_term = signal.getsignal(signal.SIGTERM)
        old_int = signal.getsignal(signal.SIGINT)
        old_hup = signal.getsignal(signal.SIGHUP) if hasattr(signal, "SIGHUP") else None

        def _restore_signals() -> None:
            signal.signal(signal.SIGTERM, old_term)
            signal.signal(signal.SIGINT, old_int)
            if old_hup is not None:
                signal.signal(signal.SIGHUP, old_hup)

        self.addCleanup(_restore_signals)

        class FakeGdbusProc:
            def __init__(self, r_fd: int, pid: int = 888001, rc_on_wait: int = 1) -> None:
                self.stdout = os.fdopen(r_fd, "rb", buffering=0)
                self.pid = pid
                self.returncode: int | None = None
                self._rc_on_wait = rc_on_wait

            def poll(self) -> int | None:
                return self.returncode

            def terminate(self) -> None:
                self.returncode = 0

            def kill(self) -> None:
                self.returncode = -9

            def wait(self, timeout: float | None = None) -> int:
                if self.returncode is None:
                    self.returncode = self._rc_on_wait
                return self.returncode

        fake = FakeSysfs()
        self.addCleanup(fake.close)

        with tempfile.TemporaryDirectory() as tmp:
            conf_path = _write_conf(
                tmp,
                "\n".join(
                    [
                        "LIMIT_FREQ_POWER_SAVER=2200000",
                        "LIMIT_FREQ_BALANCED=2800000",
                        "DISABLE_BOOST_POWER_SAVER=yes",
                        "DISABLE_BOOST_BALANCED=yes",
                    ]
                ),
                name="daemon.conf",
            )
            lock_path = os.path.join(tmp, "tuner.lock")

            # Case 1: PropertiesChanged (valid + invalid), SIGHUP reload, then SIGTERM coherent restore.
            r_fd, w_fd = os.pipe()
            proc = FakeGdbusProc(r_fd, pid=888001, rc_on_wait=0)
            orig_kill = os.kill

            def fake_kill(pid: int, sig: int) -> None:
                if pid == 888001:
                    proc.returncode = 0
                    return
                orig_kill(pid, sig)

            current_prof = ["power-saver"]

            def driver() -> None:
                try:
                    deadline = time.monotonic() + 2.0
                    while time.monotonic() < deadline and fake.read(fake.policy_path(0, "scaling_max_freq")) != "2200000":
                        time.sleep(0.01)

                    os.write(
                        w_fd,
                        b"/org/freedesktop/UPower/PowerProfiles: org.freedesktop.DBus.Properties.PropertiesChanged ('org.freedesktop.UPower.PowerProfiles', {'ActiveProfile': <'balanced'>}, @as [])\n",
                    )
                    current_prof[0] = "balanced"
                    deadline = time.monotonic() + 2.0
                    while time.monotonic() < deadline and fake.read(fake.policy_path(0, "scaling_max_freq")) != "2800000":
                        time.sleep(0.01)

                    # Unsupported profile must be ignored without corrupting last_profile.
                    os.write(
                        w_fd,
                        b"/org/freedesktop/UPower/PowerProfiles: org.freedesktop.DBus.Properties.PropertiesChanged ('org.freedesktop.UPower.PowerProfiles', {'ActiveProfile': <'unknown-mode'>}, @as [])\n",
                    )
                    time.sleep(0.03)

                    _write_conf(
                        tmp,
                        "\n".join(
                            [
                                "LIMIT_FREQ_POWER_SAVER=2200000",
                                "LIMIT_FREQ_BALANCED=2400000",
                                "DISABLE_BOOST_POWER_SAVER=yes",
                                "DISABLE_BOOST_BALANCED=yes",
                            ]
                        ),
                        name="daemon.conf",
                    )
                    orig_kill(os.getpid(), signal.SIGHUP)
                    deadline = time.monotonic() + 2.0
                    while time.monotonic() < deadline and fake.read(fake.policy_path(0, "scaling_max_freq")) != "2400000":
                        time.sleep(0.01)

                    orig_kill(os.getpid(), signal.SIGTERM)
                finally:
                    try:
                        os.close(w_fd)
                    except OSError:
                        pass

            with mock.patch.object(tuner, "RUN_LOCK_PATH", lock_path), \
                 mock.patch.object(tuner, "get_current_profile", side_effect=lambda timeout=10.0: current_prof[0]), \
                 mock.patch.object(subprocess, "Popen", return_value=proc), \
                 mock.patch.object(os, "kill", side_effect=fake_kill), \
                 redirect_stdout(io.StringIO()):
                t = threading.Thread(target=driver, daemon=True)
                t.start()
                rc = tuner.run_daemon(conf_path, fake.sysfs)
                t.join(timeout=2.0)

            self.assertEqual(rc, 0)
            self.assertTrue(os.path.exists(lock_path))
            self.assertEqual(fake.read(fake.policy_path(0, "boost")), "1")
            self.assertEqual(fake.read(fake.policy_path(0, "scaling_max_freq")), str(fake.turbo_khz))

            # Case 2: Unexpected gdbus EOF exits 1 WITHOUT calling restore_all_defaults.
            r2, w2 = os.pipe()
            os.close(w2)
            proc2 = FakeGdbusProc(r2, pid=888002, rc_on_wait=1)
            with mock.patch.object(tuner, "RUN_LOCK_PATH", lock_path), \
                 mock.patch.object(tuner, "get_current_profile", return_value="power-saver"), \
                 mock.patch.object(tuner, "restore_all_defaults") as mock_restore, \
                 mock.patch.object(subprocess, "Popen", return_value=proc2), \
                 redirect_stdout(io.StringIO()):
                rc_eof = tuner.run_daemon(conf_path, fake.sysfs)
            self.assertEqual(rc_eof, 1)
            mock_restore.assert_not_called()

            # Case 3: SIGTERM during startup before any profile applied exits 0 without restore.
            with mock.patch.object(tuner, "RUN_LOCK_PATH", lock_path), \
                 mock.patch.object(tuner, "reapply_current_profile", side_effect=lambda *a, **kw: (orig_kill(os.getpid(), signal.SIGTERM), False)[1]), \
                 mock.patch.object(tuner, "restore_all_defaults") as mock_restore2, \
                 redirect_stdout(io.StringIO()):
                rc_early = tuner.run_daemon(conf_path, fake.sysfs)
            self.assertEqual(rc_early, 0)
            mock_restore2.assert_not_called()

            # Case 4: Missing gdbus binary exits 1 cleanly instead of crashing with FileNotFoundError.
            with mock.patch.object(tuner, "RUN_LOCK_PATH", lock_path), \
                 mock.patch.object(tuner, "reapply_current_profile", return_value=False), \
                 mock.patch.object(subprocess, "Popen", side_effect=FileNotFoundError("gdbus")), \
                 redirect_stdout(io.StringIO()):
                rc_nogdbus = tuner.run_daemon(conf_path, fake.sysfs)
            self.assertEqual(rc_nogdbus, 1)


if __name__ == "__main__":
    unittest.main()
