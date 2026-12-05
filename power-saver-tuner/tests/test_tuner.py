"""Unit tests for power-saver-tuner using an isolated fake sysfs tree."""

from contextlib import redirect_stdout
import importlib.util
import io
import os
import sys
import tempfile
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

            # Stopping while PPD is in power-saver must preserve boost=0 and not touch GPU.
            tuner.restore_all_defaults(cfg, fake.sysfs, active_profile="power-saver")
            self.assertEqual(fake.read(fake.policy_path(0, "boost")), "0")
            self.assertEqual(fake.read(fake.policy_path(0, "scaling_max_freq")), str(fake.nominal_mhz * 1000))
            self.assertEqual(fake.read(os.path.join(fake.card1, "power_dpm_force_performance_level")), "low")

            # Stopping while PPD is in balanced restores boost=1, while still not touching unmanaged GPU.
            fake.simulate_boost_state(False)
            with mock.patch.object(
                tuner,
                "write_sysfs_idempotent",
                wraps=tuner.write_sysfs_idempotent,
            ):
                # Emulate boost=1 expanding cpuinfo_max_freq to turbo on policy0 before Phase 2 reads it.
                orig_write = tuner.write_sysfs_idempotent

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


if __name__ == "__main__":
    unittest.main()
