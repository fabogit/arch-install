"""Unit tests for benchmark.py CPU CPPC base frequency detection and sweep helpers."""

import os
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

sys.dont_write_bytecode = True

PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_DIR not in sys.path:
    sys.path.insert(0, PROJECT_DIR)

import benchmark  # noqa: E402


def _write(path: str, content: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)


class BenchmarkTests(unittest.TestCase):
    def test_detect_base_khz_reads_cpu_parent_acpi_cppc(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cpu_dir = os.path.join(tmp, "cpu0", "cpufreq")
            os.makedirs(cpu_dir, exist_ok=True)
            sensors = SimpleNamespace(cpu_dirs=[cpu_dir])

            # Legacy wrong path inside cpufreq/ must NOT be read.
            _write(os.path.join(cpu_dir, "acpi_cppc", "nominal_freq"), "3600\n")
            self.assertIsNone(benchmark._detect_base_khz(sensors))

            # Real kernel sysfs path under cpu0/acpi_cppc/nominal_freq.
            _write(os.path.join(tmp, "cpu0", "acpi_cppc", "nominal_freq"), "3600\n")
            self.assertEqual(benchmark._detect_base_khz(sensors), 3600000)

    def test_auto_sweep_caps_uses_acpi_cppc_independent_of_boost(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cpu_dir = os.path.join(tmp, "cpu0", "cpufreq")
            _write(os.path.join(cpu_dir, "amd_pstate_lowest_nonlinear_freq"), "1760000\n")
            _write(os.path.join(cpu_dir, "cpuinfo_max_freq"), "4426000\n")
            _write(os.path.join(tmp, "cpu0", "acpi_cppc", "nominal_freq"), "3600\n")
            sensors = SimpleNamespace(cpu_dirs=[cpu_dir])

            expected = ["nonlin", "2200MHz", "2700MHz", "3100MHz", "base", "boost"]
            for boost_state in ("1\n", "0\n"):
                _write(os.path.join(cpu_dir, "boost"), boost_state)
                self.assertEqual(benchmark.auto_sweep_caps(sensors), expected)

    def test_auto_sweep_caps_fallback_without_acpi_cppc(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cpu_dir = os.path.join(tmp, "cpu0", "cpufreq")
            _write(os.path.join(cpu_dir, "amd_pstate_lowest_nonlinear_freq"), "1760000\n")
            _write(os.path.join(cpu_dir, "cpuinfo_max_freq"), "4426000\n")
            _write(os.path.join(cpu_dir, "boost"), "1\n")
            sensors = SimpleNamespace(cpu_dirs=[cpu_dir])

            self.assertEqual(
                benchmark.auto_sweep_caps(sensors),
                ["nonlin", "2100MHz", "2400MHz", "2800MHz", "base", "boost"],
            )

    def test_apply_sweep_point_avoids_superfluous_boost_off_toggle(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cpu_dir = os.path.join(tmp, "cpu0", "cpufreq")
            _write(os.path.join(cpu_dir, "cpuinfo_min_freq"), "560000\n")
            _write(os.path.join(cpu_dir, "cpuinfo_max_freq"), "4426000\n")
            _write(os.path.join(cpu_dir, "scaling_min_freq"), "1760000\n")
            _write(os.path.join(tmp, "cpu0", "acpi_cppc", "nominal_freq"), "3600\n")
            sensors = SimpleNamespace(cpu_dirs=[cpu_dir], amdgpu_cards=[])

            with mock.patch.object(benchmark, "reselect_profile"), \
                 mock.patch.object(benchmark.time, "sleep"), \
                 mock.patch.object(benchmark, "_set_cpu_boost") as mock_boost, \
                 mock.patch.object(benchmark, "write_sysfs") as mock_write, \
                 mock.patch.object(benchmark, "get_drm_cards", return_value=[]):
                benchmark.apply_sweep_point(sensors, "performance", "4200MHz", "auto")

            mock_boost.assert_called_once_with(sensors, True)
            mock_write.assert_called_with(os.path.join(cpu_dir, "scaling_max_freq"), 4200000)


if __name__ == "__main__":
    unittest.main()
