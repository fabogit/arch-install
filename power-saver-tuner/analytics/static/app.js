(function () {
  "use strict";

  const WORKLOADS = ["idle", "burst", "st", "mt"];
  const WORKLOAD_LABELS = {
    idle: "Idle (Average Power)",
    burst: "Burst (Interactive Latency)",
    st: "Single-Thread (Fixed Work)",
    mt: "Multi-Thread (Fixed Work)"
  };
  const PROFILE_LABELS = {
    "power-saver": "Power Saver",
    "balanced": "Balanced",
    "performance": "Performance"
  };
  const CHART_COLORS = [
    "var(--chart-1)",
    "var(--chart-2)",
    "var(--chart-3)",
    "var(--chart-4)",
    "var(--chart-5)",
    "var(--chart-6)"
  ];

  const PAGES = [
    {
      id: "fleet",
      label: "Fleet Summary",
      desc: "Cross-machine verdict cards comparing Laptop (Arch), Mini PC, and Desktop tuning winners"
    },
    {
      id: "overview",
      label: "Run Overview",
      desc: "Executive summary, hardware insights, and operating-point table for the selected run"
    },
    {
      id: "curves",
      label: "Efficiency & Pareto",
      desc: "Speed vs energy Pareto frontier, frequency cap response curves, and thermal trade-offs"
    },
    {
      id: "spectrum",
      label: "Spectrum & Tuning",
      desc: "Stitched full frequency curve across sweeps, cap saturation & thermal stress, AC vs BAT, and config builder"
    },
    {
      id: "gpu",
      label: "GPU & Idle",
      desc: "Isolated AMDGPU DPM (auto vs low) impact on idle draw and burst responsiveness"
    },
    {
      id: "battery",
      label: "Battery Lab",
      desc: "Interactive platform overhead simulator (E_total = E_base + P_ext * t) vs measured battery draw"
    },
    {
      id: "compare",
      label: "Compare & Diagnostics",
      desc: "Type-safe multi-run overlays, repetition stability, telemetry audit, and CSV export"
    }
  ];

  const GLOSSARY_TERMS = [
    {
      key: "rapl",
      term: "RAPL (Running Average Power Limit)",
      direction: "Lower Joules (J) is better",
      short: "Hardware CPU package energy counter from Intel/AMD powercap.",
      detail: "Measures total package energy (CPU cores, L3 cache, memory controller, and on APUs shared SoC rails). Excludes display backlight, NVMe, Wi-Fi, and discrete PCIe GPUs.",
      why: "Used as the baseline energy counter for fixed-work CPU tests so you see actual energy per unit of completed work rather than noisy wall estimates."
    },
    {
      key: "ppt",
      term: "AMDGPU PPT (Package Power Tracking)",
      direction: "Depends on APU vs dGPU",
      short: "Power reported by the amdgpu hwmon sensor.",
      detail: "On AMD APUs (Ryzen 7840U, Ryzen 6900HX), AMDGPU PPT reports whole-SoC package power (CPU + iGPU combined) and rises alongside CPU multi-thread loads. On discrete Radeon GPUs (RX 9070), it reports only the GPU board power.",
      why: "Prevents double-counting: APU SoC PPT is NOT added to RAPL, whereas discrete GPU power IS added to RAPL to obtain Total CPU+GPU energy."
    },
    {
      key: "apu_soc",
      term: "APU SoC Mode (Non-Additive)",
      direction: "Diagnostic classification",
      short: "Whole-SoC power mode for integrated graphics.",
      detail: "Automatically detected when AMDGPU power scales proportionally with CPU MT/burst power (+delta_GPU / +delta_RAPL > 0.45) or sits within the shared SoC idle envelope, then inherited across same-host sweeps.",
      why: "Keeps APU totals accurate instead of falsely doubling package watts."
    },
    {
      key: "dgpu",
      term: "Discrete GPU Mode (Additive)",
      direction: "Diagnostic classification",
      short: "Independent PCIe GPU power summed with CPU RAPL.",
      detail: "Detected when AMDGPU power stays independent of CPU multi-thread load (for example, desktop Ryzen 3700X + Radeon RX 9070). Total system compute+GPU power equals RAPL + AMDGPU.",
      why: "Captures both CPU and GPU card savings when lowering AMDGPU DPM on a desktop."
    },
    {
      key: "edp",
      term: "EDP (Energy-Delay Product = E × t)",
      direction: "Lower is better",
      short: "Combined score multiplying Energy (J) by Duration (s) or p95 latency (ms).",
      detail: "Unlike raw Joules alone, EDP penalizes settings that save 2% energy at the cost of making tasks take twice as long. The minimum-EDP operating point marks the practical tuning sweet spot.",
      why: "Highlights the frequency cap that delivers crisp responsiveness and low energy together."
    },
    {
      key: "pareto",
      term: "Pareto Frontier",
      direction: "Bottom-left corner is optimal",
      short: "Points not strictly beaten on both speed and energy simultaneously.",
      detail: "Points circled with a green halo cannot be outperformed in both completion time and energy at the same time. Stepping along the dashed green frontier trades execution speed for battery/power savings.",
      why: "Points above/right of the green frontier are strictly suboptimal — another cap is both faster and uses less energy."
    },
    {
      key: "race_to_idle",
      term: "Race-to-Idle",
      direction: "Avoid over-clamping",
      short: "Finishing faster lets the whole platform drop back to low-power idle sooner.",
      detail: "If CPU clocks are capped too low, completion time stretches enough that constant static power (uncore, RAM, display backlight P_ext) exceeds dynamic core power savings, increasing total energy.",
      why: "Explains why 1100 MHz (`nonlin`) often consumes MORE total Joules on ST/MT tasks than 2200–2800 MHz."
    },
    {
      key: "p95",
      term: "Burst p95 Latency (ms)",
      direction: "Lower is better (ms)",
      short: "95th percentile chunk completion time during interactive 100 ms burst slots.",
      detail: "Models interactive UI work (15 ms work chunks scheduled every 100 ms). p95 captures occasional sluggish frames when CPU frequency scaling ramps too slowly or caps are too low.",
      why: "Detects whether `power-saver` or GPU DPM `low` introduces noticeable interactive stutter."
    },
    {
      key: "nonlin",
      term: "nonlin (lowest_nonlinear_freq)",
      direction: "Reference frequency floor",
      short: "Lowest CPU frequency where voltage still scales usefully.",
      detail: "Read from amd-pstate CPPC sysfs. Below this clock, CPU cores run slower with virtually no additional voltage reduction, hurting energy per task.",
      why: "Serves as the lowest frequency cap tested in CPU sweeps (around 1.1 GHz on laptops/mini-PC)."
    },
    {
      key: "base",
      term: "base (Nominal / Base Frequency)",
      direction: "Reference sustained clock",
      short: "Guaranteed sustained non-boost frequency (`boost=0`).",
      detail: "Uses `acpi_cppc/nominal_freq` or `base_frequency` with CPU boost disabled. Eliminates turbo voltage/temperature spikes while maintaining strong multi-core throughput.",
      why: "Acts as the anchor for comparing intermediate frequency caps (e.g. 2200–2800 MHz) and `boost`."
    },
    {
      key: "boost",
      term: "CPU Boost (Turbo)",
      direction: "Trade-off: fastest vs hottest",
      short: "Allows transient clocks above base frequency (`boost=1`).",
      detail: "Boost pushes single-thread completion times to the minimum, but on multi-thread loads increases voltage quadratically and raises peak Tctl temperature.",
      why: "Comparing `base` against `boost` reveals whether turbo costs excessive energy and thermal noise."
    },
    {
      key: "epp",
      term: "EPP (Energy Performance Preference)",
      direction: "Hardware ramp aggressiveness",
      short: "amd-pstate-epp hint controlling clock ramp behavior inside [min, max].",
      detail: "Set by power-profiles-daemon (`power`, `balance_power`, `balance_performance`, `performance`). Pure CPU sweeps hold EPP fixed (`balanced`) so clock cap effects are isolated cleanly.",
      why: "Avoids confounding frequency cap results with governor/EPP differences across profiles."
    },
    {
      key: "gpu_dpm",
      term: "AMDGPU DPM (`auto` vs `low`)",
      direction: "Save idle W without hurting p95",
      short: "sysfs `power_dpm_force_performance_level` GPU clock state.",
      detail: "Dedicated `gpu-sweep` runs isolate DPM `auto` vs `low` at a constant CPU cap (`base`) across idle and interactive burst workloads.",
      why: "Shows whether locking GPU clocks to `low` meaningfully cuts idle power (helpful on discrete GPUs) or is negligible (often < 0.2 W on modern APUs)."
    },
    {
      key: "p_ext",
      term: "Platform Overhead P_ext (W)",
      direction: "Shifts optimal cap faster as P_ext grows",
      short: "Non-CPU system power draw during execution (display, RAM, VRM, Wi-Fi, SSD).",
      detail: "Modeled in the Battery Lab as E_total = E_base + P_ext × t. High display brightness raises P_ext, penalizing slower clocks and shifting the optimal cap upward.",
      why: "Bridges clean AC/RAPL measurements with real-world laptop battery runtime."
    },
    {
      key: "work_units",
      term: "Calibration Work Units",
      direction: "Normalized across runs via / 100k units",
      short: "Fixed work chunk size measured during pre-benchmark calibration.",
      detail: "benchmark.py calibrates ~5 s of CPU work and multiplies exact units per task so every cell performs identical work. Raw totals scale slightly if different sessions calibrated different counts.",
      why: "Cross-run comparisons normalize energy per 100,000 units so different calibration runs compare apples-to-apples."
    },
    {
      key: "tctl",
      term: "Tctl Peak Temperature (°C)",
      direction: "Lower is cooler & quieter (< 75 °C)",
      short: "Maximum AMD k10temp die temperature reached during a workload.",
      detail: "Values below 75 °C generally keep fans silent; 75–90 °C indicates audible ramp; >= 90 °C approaches thermal throttling ceilings.",
      why: "Helps verify whether a slightly higher energy or speed target runs dramatically cooler."
    },
    {
      key: "bat_j",
      term: "Measured Battery Energy (bat_j)",
      direction: "Lower is better (true wall/pack draw)",
      short: "Total battery discharge Joules integrated from `/sys/class/power_supply/BAT*`.",
      detail: "Includes everything: CPU, iGPU, panel backlight, RAM, fans, VRM efficiency, and background devices. Allows computing implied `P_ext = (bat_j - rapl_j) / duration`.",
      why: "Validates synthetic Battery Lab simulations against actual laptop battery telemetry."
    }
  ];

  const GLOSSARY_MAP = new Map(GLOSSARY_TERMS.map((g) => [g.key, g]));

  const state = {
    datasets: [],
    activeTab: "fleet",
    primaryUid: null,
    kindFilter: "all",
    collapsedHosts: new Set(),
    drawerOpen: false,
    panelOpen: {},
    overviewBasis: "auto",
    compareUids: new Set(),
    compareSubTab: "compare",
    curvesWorkload: "st",
    curvesBasis: "total",
    curvesYMetric: "energy",
    curvesNormalized: false,
    curvesShowReps: true,
    curvesMultiRun: false,
    highlightSeries: null,
    simWorkload: "st",
    simPext: 4.0,
    compareWorkload: "st",
    compareMetric: "norm_energy",
    spectrumHost: null,
    spectrumWorkload: "st",
    spectrumMetric: "energy",
    spectrumPower: "all",
    spectrumAnchor: "normalized",
    advisorObjective: "edp",
    advisorPsMaxTemp: 50,
    advisorBalMaxTemp: 65,
    advisorPerfMaxTemp: 85,
    advisorAvoidCliff: true,
    spectrumSections: { a: true, b: true, c: true, d: true },
    auditSectionOpen: true,
    auditWarnGroupOpen: true,
    auditCleanGroupOpen: false,
    auditHostFilter: "all",
    rawSectionOpen: true,
    rawHostFilter: "all",
    rawRunFilter: "all",
    rawKindFilter: "all",
    rawPowerFilter: "all",
    rawWorkloadFilter: "all",
    rawConditionFilter: "all",
    rawBoostFilter: "all",
    rawOnlyAnomalies: false,
    rawHotOnly: false,
    rawSortCol: "rep",
    rawSortAsc: true,
    glossaryQuery: "",
    glossaryFocusKey: null
  };

  // ---------------------------------------------------------------------------
  // Math, Formatting & Classification Helpers
  // ---------------------------------------------------------------------------
  function isNum(v) {
    return typeof v === "number" && Number.isFinite(v);
  }

  function median(arr) {
    const clean = arr.filter(isNum).slice().sort((a, b) => a - b);
    if (!clean.length) return null;
    const mid = Math.floor(clean.length / 2);
    return clean.length % 2 === 1 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
  }

  function stats(arr) {
    const clean = arr.filter(isNum);
    if (!clean.length) return null;
    return {
      median: median(clean),
      min: Math.min(...clean),
      max: Math.max(...clean),
      mean: clean.reduce((a, b) => a + b, 0) / clean.length,
      n: clean.length
    };
  }

  function fmt(v, dec) {
    if (!isNum(v)) return "n/a";
    return v.toFixed(dec == null ? 2 : dec);
  }

  function fmtDelta(v) {
    if (!isNum(v)) return "n/a";
    const sign = v > 0 ? "+" : "";
    return sign + v.toFixed(1) + "%";
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function shortDate(ts) {
    if (!ts) return "unknown";
    const m = String(ts).match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
    return m ? (m[1] + " " + m[2]) : String(ts).slice(0, 16);
  }

  function shortTime(ts) {
    if (!ts) return "?";
    const m = String(ts).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})/);
    return m ? `${m[3]}/${m[2]} ${m[4]}` : String(ts).slice(0, 16);
  }

  function shortProfile(p) {
    if (p === "power-saver") return "PS";
    if (p === "balanced") return "Bal";
    if (p === "performance") return "Perf";
    return p || "?";
  }

  function pointLabel(mode, profile, condition) {
    if (mode === "sweep") return condition;
    if (mode === "current") return shortProfile(profile) + " curr";
    return shortProfile(profile) + " " + String(condition).toUpperCase();
  }

  function hasBatteryData(ds) {
    return Boolean(ds && ds.runs.some((r) => isNum(r.bat_j) || isNum(r.bat_w)));
  }

  function powerSourceLabel(ds) {
    if (!ds || !ds.meta) return "Wall";
    if (hasBatteryData(ds) || ds.meta.ac_online === false) return "BAT";
    if (ds.meta.ac_online === true) return "AC";
    return "Wall";
  }

  function classifyRunKind(ds) {
    const mode = (ds && ds.meta && ds.meta.mode) || "ab";
    if (mode === "ab") {
      return { kind: "ab", badge: "A/B", label: "A/B Comparison", short: "A/B" };
    }
    if (mode === "current") {
      return { kind: "current", badge: "SNAP", label: "State Snapshot", short: "Snapshot" };
    }
    const hasCompute = Boolean(ds && ds.runs && ds.runs.some((r) => r.workload === "st" || r.workload === "mt"));
    const fn = String((ds && ds.filename) || "").toLowerCase();
    const allGpuConds = Boolean(
      ds && ds.cells && ds.cells.length && ds.cells.every((c) => String(c.condition || "").includes("gpu:"))
    );
    if (!hasCompute || fn.includes("gpu-sweep") || allGpuConds) {
      return { kind: "gpu-sweep", badge: "GPU", label: "GPU DPM Sweep", short: "GPU Sweep" };
    }
    return { kind: "cpu-sweep", badge: "CPU", label: "CPU Cap Sweep", short: "CPU Sweep" };
  }

  function termBadge(key, text) {
    const g = GLOSSARY_MAP.get(key);
    const label = g ? `${g.term}: ${g.short}` : `Explain ${key}`;
    const inner = text ? `${esc(text)} ?` : "?";
    return `<button type="button" class="term-chip" data-term="${esc(key)}" aria-label="${esc(label)}" aria-expanded="false">${inner}</button>`;
  }

  // ---------------------------------------------------------------------------
  // Dataset Normalization (Handles Both Compact v1 & Raw benchmark.py JSON)
  // ---------------------------------------------------------------------------
  function parseMhzFromList(vals) {
    const arr = Array.isArray(vals) ? vals : (vals != null ? [vals] : []);
    let best = null;
    for (const item of arr) {
      const n = parseInt(String(item).trim(), 10);
      if (Number.isFinite(n) && n > 0 && (best == null || n > best)) best = n;
    }
    return best != null ? Math.round(best / 1000) : null;
  }

  function parseBoostFromState(sb) {
    if (!sb || typeof sb !== "object") return null;
    if (Array.isArray(sb.boost) && sb.boost.length) {
      const v = String(sb.boost[0]).trim();
      if (v === "0" || v === "1") return Number(v);
    }
    const gb = String(sb.global_boost || "").trim();
    if (gb === "0" || gb === "1") return Number(gb);
    return null;
  }

  function joinUnique(vals) {
    const arr = vals && typeof vals === "object" && !Array.isArray(vals)
      ? Object.values(vals)
      : (Array.isArray(vals) ? vals : (vals != null ? [vals] : []));
    const out = [];
    for (const item of arr) {
      const s = String(item).trim();
      if (s && !s.startsWith("<ERR:") && !out.includes(s)) out.push(s);
    }
    return out.length ? out.join(",") : null;
  }

  function detectDriftJs(before, after) {
    if (!before || !after || typeof before !== "object" || typeof after !== "object") return "";
    const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).sort();
    const changed = keys.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
    return changed.join(",");
  }

  function detectGpuIsSocJs(runs, gpuLabels) {
    const idleR = runs.filter((r) => r.workload === "idle" && isNum(r.rapl_w)).map((r) => r.rapl_w);
    const idleG = runs.filter((r) => r.workload === "idle" && isNum(r.gpu_w)).map((r) => r.gpu_w);
    const burstR = runs.filter((r) => r.workload === "burst" && isNum(r.rapl_w)).map((r) => r.rapl_w);
    const burstG = runs.filter((r) => r.workload === "burst" && isNum(r.gpu_w)).map((r) => r.gpu_w);
    const stR = runs.filter((r) => r.workload === "st" && isNum(r.rapl_w)).map((r) => r.rapl_w);
    const stG = runs.filter((r) => r.workload === "st" && isNum(r.gpu_w)).map((r) => r.gpu_w);
    const mtR = runs.filter((r) => r.workload === "mt" && isNum(r.rapl_w)).map((r) => r.rapl_w);
    const mtG = runs.filter((r) => r.workload === "mt" && isNum(r.gpu_w)).map((r) => r.gpu_w);
    if (!idleG.length && !burstG.length && !stG.length && !mtG.length) {
      return { isSoc: false, reason: "No AMDGPU power readings found", confidence: "low" };
    }
    if (idleR.length && idleG.length && mtR.length && mtG.length) {
      const medIr = median(idleR), medIg = median(idleG);
      const medMr = median(mtR), medMg = median(mtG);
      const dr = medMr - medIr, dg = medMg - medIg;
      if (dr > 2.0) {
        const ratio = dg / dr;
        if (ratio > 0.30 && medMg <= medMr * 1.25) {
          return {
            isSoc: true,
            reason: `APU SoC PPT: AMDGPU power tracks CPU MT load (+${dg.toFixed(1)} W vs RAPL +${dr.toFixed(1)} W); not added to RAPL`,
            confidence: "high"
          };
        }
        if (ratio < 0.20) {
          return {
            isSoc: false,
            reason: `Discrete GPU: AMDGPU power independent of CPU MT load (+${dg.toFixed(1)} W vs RAPL +${dr.toFixed(1)} W); added to RAPL`,
            confidence: "high"
          };
        }
      }
    }
    if (stR.length && stG.length && mtR.length && mtG.length) {
      const medSr = median(stR), medSg = median(stG);
      const medMr = median(mtR), medMg = median(mtG);
      const dr = medMr - medSr, dg = medMg - medSg;
      if (dr > 2.0) {
        const ratio = dg / dr;
        if (ratio > 0.35 && medMg <= medMr * 1.25) {
          return {
            isSoc: true,
            reason: `APU SoC PPT: AMDGPU power tracks CPU ST->MT load (+${dg.toFixed(1)} W vs RAPL +${dr.toFixed(1)} W); not added to RAPL`,
            confidence: "high"
          };
        }
        if (ratio < 0.20) {
          return {
            isSoc: false,
            reason: `Discrete GPU: AMDGPU power is independent of CPU ST->MT load (+${dg.toFixed(1)} W vs RAPL +${dr.toFixed(1)} W); added to RAPL`,
            confidence: "high"
          };
        }
      }
    }
    if (idleR.length && idleG.length && burstR.length && burstG.length) {
      const medIr = median(idleR), medIg = median(idleG);
      const medBr = median(burstR), medBg = median(burstG);
      const dr = medBr - medIr, dg = medBg - medIg;
      if (dr > 1.0) {
        const ratio = dg / dr;
        if (ratio > 0.45 && medBg <= medBr * 1.35) {
          return {
            isSoc: true,
            reason: `APU SoC PPT: AMDGPU power tracks CPU burst load (+${dg.toFixed(1)} W vs RAPL +${dr.toFixed(1)} W); not added to RAPL`,
            confidence: "medium"
          };
        }
      }
    }
    if (idleR.length && idleG.length) {
      const medIr = median(idleR), medIg = median(idleG);
      const hasPpt = Object.values(gpuLabels || {}).some((v) => String(v).toUpperCase() === "PPT");
      if (hasPpt && medIr > 0 && Math.abs(medIg - medIr) / Math.max(medIg, medIr) < 0.15) {
        return { isSoc: true, reason: "APU SoC PPT: idle AMDGPU PPT matches RAPL package power", confidence: "low" };
      }
      if (hasPpt && medIg <= 12.0 && medIr <= 12.0 && medIg >= medIr * 0.7) {
        return {
          isSoc: true,
          reason: `APU SoC PPT: low idle PPT envelope (${medIg.toFixed(1)} W vs RAPL ${medIr.toFixed(1)} W) without MT workload; not added to RAPL`,
          confidence: "low"
        };
      }
    }
    return { isSoc: false, reason: "Discrete GPU mode assumed (AMDGPU power summed with RAPL)", confidence: "low" };
  }

  function hydrateDataset(raw, filename, preloaded) {
    if (!raw || typeof raw !== "object") throw new Error("Invalid JSON root");
    let ds;

    if (raw.v === 1 && Array.isArray(raw.cells) && Array.isArray(raw.runs) && (!raw.runs.length || Array.isArray(raw.runs[0]))) {
      const cells = raw.cells.map((c, idx) => ({
        idx,
        rep: c[0],
        profile: c[1],
        condition: c[2],
        settled: Boolean(c[3]),
        cap_mhz: c[4],
        min_mhz: c[5],
        boost: c[6],
        epp: c[7],
        gov: c[8],
        gpu_dpm: c[9]
      }));
      const runs = raw.runs.map((r) => {
        const cell = cells[r[0]] || {};
        return {
          cell_idx: r[0],
          rep: cell.rep,
          profile: cell.profile,
          condition: cell.condition,
          settled: cell.settled,
          cap_mhz: cell.cap_mhz,
          min_mhz: cell.min_mhz,
          boost: cell.boost,
          epp: cell.epp,
          gov: cell.gov,
          gpu_dpm: cell.gpu_dpm,
          workload: r[1],
          elapsed_s: r[2],
          rapl_j: r[3],
          rapl_w: r[4],
          gpu_w: r[5],
          bat_w: r[6],
          bat_j: r[7],
          dur_s: r[8],
          workers: r[9],
          units: r[10],
          p50: r[11],
          p95: r[12],
          lmax: r[13],
          miss: r[14],
          chunks: r[15],
          fmean: r[16],
          fpeak: r[17],
          t0: r[18],
          tmax: r[19],
          cool_s: r[20],
          fan_rpm: r[21],
          drift_str: r[22] || ""
        };
      });
      ds = {
        id: raw.id || filename || "run",
        filename: raw.filename || filename || "benchmark.json",
        meta: Object.assign({}, raw.meta),
        cal: Object.assign({}, raw.cal),
        warnings: Array.isArray(raw.warnings) ? raw.warnings.slice() : [],
        cells,
        runs
      };
    } else if (raw.meta && typeof raw.meta === "object" && Array.isArray(raw.runs)) {
      const meta = raw.meta;
      const args = meta.args && typeof meta.args === "object" ? meta.args : {};
      const cal = raw.calibration && typeof raw.calibration === "object" ? raw.calibration : {};
      const gpuSensors = meta.gpu_power_sensors && typeof meta.gpu_power_sensors === "object" ? meta.gpu_power_sensors : {};
      const gpuLabels = {};
      for (const [k, v] of Object.entries(gpuSensors)) {
        gpuLabels[k] = v && typeof v === "object" ? v.label : String(v);
      }

      const cellMap = new Map();
      const cells = [];
      function getCell(rec) {
        const rep = Number(rec.rep || 0);
        const profile = String(rec.profile || "unknown");
        const condition = String(rec.condition || "unknown");
        const key = `${rep}::${profile}::${condition}`;
        if (cellMap.has(key)) return cellMap.get(key);
        let sb = rec.state_before && typeof rec.state_before === "object" ? rec.state_before : {};
        let settled = true;
        for (const cm of raw.cells || []) {
          if (cm && Number(cm.rep) === rep && String(cm.profile || "unknown") === profile && String(cm.condition || "unknown") === condition) {
            settled = Boolean(cm.settled);
            if (!Object.keys(sb).length && cm.state) sb = cm.state;
            break;
          }
        }
        const cell = {
          idx: cells.length,
          rep,
          profile,
          condition,
          settled,
          cap_mhz: parseMhzFromList(sb.scaling_max_freq),
          min_mhz: parseMhzFromList(sb.scaling_min_freq),
          boost: parseBoostFromState(sb),
          epp: joinUnique(sb.energy_performance_preference),
          gov: joinUnique(sb.scaling_governor),
          gpu_dpm: joinUnique(sb.gpu_dpm)
        };
        cellMap.set(key, cell);
        cells.push(cell);
        return cell;
      }

      const runs = [];
      let ecLagCount = 0;
      for (const rec of raw.runs) {
        if (!rec || typeof rec !== "object" || !rec.workload) continue;
        const cell = getCell(rec);
        const elapsed = isNum(rec.elapsed_s) ? rec.elapsed_s : null;
        const raplJ = isNum(rec.rapl_j) ? rec.rapl_j : null;
        const batW = isNum(rec.bat_avg_w) ? rec.bat_avg_w : null;
        let batJ = isNum(rec.bat_j) ? rec.bat_j : null;
        if (batJ == null && batW != null && elapsed > 0) batJ = batW * elapsed;
        if (batJ != null && raplJ != null && batJ < raplJ * 0.98) {
          batJ = null;
          ecLagCount++;
        } else if (rec.bat_j_ec_lag_raw != null) {
          ecLagCount++;
        }
        const fpeak = isNum(rec.freq_peak_core_mean_mhz)
          ? rec.freq_peak_core_mean_mhz
          : (isNum(rec.freq_top1_mean_mhz) ? rec.freq_top1_mean_mhz : (isNum(rec.freq_max_mhz) ? rec.freq_max_mhz : null));
        runs.push({
          cell_idx: cell.idx,
          rep: cell.rep,
          profile: cell.profile,
          condition: cell.condition,
          settled: cell.settled,
          cap_mhz: cell.cap_mhz,
          min_mhz: cell.min_mhz,
          boost: cell.boost,
          epp: cell.epp,
          gov: cell.gov,
          gpu_dpm: cell.gpu_dpm,
          workload: String(rec.workload),
          elapsed_s: elapsed,
          rapl_j: raplJ,
          rapl_w: isNum(rec.rapl_avg_w) ? rec.rapl_avg_w : null,
          gpu_w: isNum(rec.amdgpu_avg_w_total) ? rec.amdgpu_avg_w_total : null,
          bat_w: batW,
          bat_j: batJ,
          dur_s: isNum(rec.duration_s) ? rec.duration_s : null,
          workers: isNum(rec.workers) ? rec.workers : null,
          units: isNum(rec.units_per_worker) ? rec.units_per_worker : (isNum(rec.burst_units) ? rec.burst_units : null),
          p50: isNum(rec.lat_p50_ms) ? rec.lat_p50_ms : null,
          p95: isNum(rec.lat_p95_ms) ? rec.lat_p95_ms : null,
          lmax: isNum(rec.lat_max_ms) ? rec.lat_max_ms : null,
          miss: isNum(rec.missed_slots) ? rec.missed_slots : null,
          chunks: isNum(rec.chunks) ? rec.chunks : null,
          fmean: isNum(rec.freq_mean_mhz) ? rec.freq_mean_mhz : null,
          fpeak,
          t0: isNum(rec.temp_start_c) ? rec.temp_start_c : null,
          tmax: isNum(rec.temp_max_c) ? rec.temp_max_c : null,
          cool_s: isNum(rec.cooldown_s) ? rec.cooldown_s : null,
          fan_rpm: isNum(rec.fan_rpm_max_any) ? rec.fan_rpm_max_any : null,
          drift_str: detectDriftJs(rec.state_before, rec.state_after)
        });
      }
      if (!runs.length) throw new Error("No valid workload runs in JSON");
      const det = detectGpuIsSocJs(runs, gpuLabels);
      const baseName = String(filename || "benchmark.json").split("/").pop();
      const stem = baseName.replace(/\.json$/i, "");
      const ppdVer = meta.ppd_version ? String(meta.ppd_version).split(/\r?\n/).map((s) => s.trim()).filter(Boolean).join(" / ") : null;

      const warningsList = Array.isArray(raw.warnings) ? raw.warnings.slice() : [];
      if (ecLagCount && !warningsList.some((w) => String(w).includes("Battery EC lag"))) {
        warningsList.push(`Battery EC lag detected on ${ecLagCount} run(s) (measured battery J < RAPL package J); bat_j omitted for those runs.`);
      }

      ds = {
        id: stem.startsWith("benchmark-") ? stem.slice("benchmark-".length) : stem,
        filename: baseName,
        meta: {
          hostname: meta.hostname || "unknown",
          timestamp: meta.timestamp || "",
          kernel: meta.kernel || "",
          ppd_version: ppdVer,
          amd_pstate_status: meta.amd_pstate_status || null,
          cpu_count: meta.cpu_count || null,
          ac_online: meta.ac_online !== undefined ? meta.ac_online : null,
          config_sha256: meta.config_sha256 || null,
          rapl_available: meta.rapl_available !== undefined ? meta.rapl_available : null,
          mode: args.mode || "ab",
          reps: args.reps || null,
          profiles: args.profiles || null,
          sweep_profile: args.sweep_profile || null,
          sweep_caps: args.sweep_caps || null,
          sweep_gpu: args.sweep_gpu || null,
          gpu_labels: gpuLabels,
          gpu_is_soc: det.isSoc,
          gpu_is_soc_reason: det.reason,
          gpu_is_soc_confidence: det.confidence
        },
        cal: {
          rate: isNum(cal.rate_units_per_s) ? cal.rate_units_per_s : null,
          work_units: cal.work_units || null,
          burst_units: cal.burst_units || null
        },
        warnings: warningsList,
        cells,
        runs
      };
    } else {
      throw new Error("Unrecognized benchmark JSON schema");
    }

    ds.uid = `${ds.meta.hostname}::${ds.meta.timestamp || ds.id}::${ds.filename}`;
    ds.kindInfo = classifyRunKind(ds);
    ds.powerSrc = powerSourceLabel(ds);
    ds.preloaded = Boolean(preloaded);
    ds.selected = true;
    recomputeDerived(ds);
    return ds;
  }

  function reconcileHostGpuModels(datasets) {
    const proven = new Map();
    for (const ds of datasets || []) {
      const host = ds && ds.meta && ds.meta.hostname;
      if (host && host !== "unknown" && ds.meta.gpu_is_soc_confidence === "high") {
        proven.set(host, { isSoc: Boolean(ds.meta.gpu_is_soc), filename: ds.filename || "MT dataset" });
      }
    }
    for (const ds of datasets || []) {
      const host = ds && ds.meta && ds.meta.hostname;
      if (!host || !proven.has(host)) continue;
      if (ds.meta.gpu_is_soc_manual || ds.meta.gpu_is_soc_confidence === "high" || ds.meta.gpu_is_soc_confidence === "manual") {
        continue;
      }
      const ref = proven.get(host);
      ds.meta.gpu_is_soc = ref.isSoc;
      ds.meta.gpu_is_soc_confidence = "inherited";
      ds.meta.gpu_is_soc_reason = ref.isSoc
        ? `Inherited from ${host} MT dataset (${ref.filename}): APU SoC PPT (not added to RAPL)`
        : `Inherited from ${host} MT dataset (${ref.filename}): Discrete GPU (added to RAPL)`;
      recomputeDerived(ds);
    }
    return datasets;
  }

  function recomputeDerived(ds) {
    const mode = ds.meta.mode || "ab";
    const isSoc = Boolean(ds.meta.gpu_is_soc);

    for (const r of ds.runs) {
      r.pointKey = `${r.profile}::${r.condition}`;
      r.pointLabel = pointLabel(mode, r.profile, r.condition);

      if (isSoc) {
        r.total_w = isNum(r.rapl_w) ? r.rapl_w : (isNum(r.gpu_w) ? r.gpu_w : null);
        r.total_j = isNum(r.rapl_j)
          ? r.rapl_j
          : (isNum(r.gpu_w) && isNum(r.elapsed_s) ? r.gpu_w * r.elapsed_s : null);
      } else {
        if (isNum(r.rapl_w) && isNum(r.gpu_w)) r.total_w = r.rapl_w + r.gpu_w;
        else r.total_w = isNum(r.rapl_w) ? r.rapl_w : (isNum(r.gpu_w) ? r.gpu_w : null);

        if (isNum(r.rapl_j) && isNum(r.gpu_w) && isNum(r.elapsed_s)) {
          r.total_j = r.rapl_j + r.gpu_w * r.elapsed_s;
        } else {
          r.total_j = isNum(r.rapl_j) ? r.rapl_j : null;
        }
      }

      r.edp = (isNum(r.total_j) && isNum(r.dur_s)) ? r.total_j * r.dur_s : null;
    }

    ds.anomalies = computeAnomalies(ds);
  }

  // ---------------------------------------------------------------------------
  // Anomaly Detection Engine
  // ---------------------------------------------------------------------------
  function computeAnomalies(ds) {
    const list = [];

    for (const w of ds.warnings || []) {
      list.push({
        severity: "warning",
        code: "script_warning",
        title: "Benchmark harness warning",
        detail: String(w),
        keys: []
      });
    }

    const driftRuns = ds.runs.filter((r) => r.drift_str);
    if (driftRuns.length) {
      list.push({
        severity: "warning",
        code: "state_drift",
        title: `Sysfs state drift in ${driftRuns.length} run(s)`,
        detail: `Changed keys during workload: ${Array.from(new Set(driftRuns.map((r) => r.drift_str))).join("; ")}`,
        keys: Array.from(new Set(driftRuns.map((r) => r.pointKey)))
      });
    }

    const unsettled = ds.cells.filter((c) => !c.settled);
    if (unsettled.length) {
      list.push({
        severity: "warning",
        code: "unsettled_cell",
        title: `${unsettled.length} cell(s) failed sysfs settle check`,
        detail: unsettled.map((c) => `${c.profile}/${c.condition}`).join(", "),
        keys: unsettled.map((c) => `${c.profile}::${c.condition}`)
      });
    }

    if (ds.meta.mode === "ab") {
      const capGroups = new Map();
      for (const c of ds.cells) {
        if (!c.cap_mhz) continue;
        const sig = `${c.cap_mhz}::${c.boost}::${c.epp}::${c.gpu_dpm}`;
        if (!capGroups.has(sig)) capGroups.set(sig, new Set());
        capGroups.get(sig).add(`${c.profile} ${c.condition.toUpperCase()}`);
      }
      for (const [sig, set] of capGroups.entries()) {
        if (set.size > 1) {
          list.push({
            severity: "info",
            code: "identical_hardware_state",
            title: `Identical hardware state across ${Array.from(set).join(" & ")}`,
            detail: `Both conditions resolved to cap=${sig.split("::")[0]} MHz, boost=${sig.split("::")[1]}, epp=${sig.split("::")[2]}, gpu=${sig.split("::")[3]}.`,
            keys: []
          });
        }
      }
    }

    const groups = new Map();
    for (const r of ds.runs) {
      const k = `${r.pointKey}::${r.workload}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }

    for (const [, grp] of groups.entries()) {
      if (grp.length < 2) continue;
      const sample = grp[0];
      if (sample.workload === "idle" || sample.workload === "burst") {
        for (const [field, label] of [["rapl_w", "RAPL W"], ["gpu_w", "AMDGPU W"], ["bat_w", "Battery W"]]) {
          const vals = grp.map((r) => r[field]).filter(isNum);
          if (vals.length >= 2 && Math.min(...vals) > 0) {
            const ratio = Math.max(...vals) / Math.min(...vals);
            if (ratio > 1.20) {
              list.push({
                severity: "warning",
                code: "power_variance",
                title: `High ${sample.workload} ${label} variance on ${sample.pointLabel}`,
                detail: `Range ${Math.min(...vals).toFixed(2)}–${Math.max(...vals).toFixed(2)} W (${((ratio - 1) * 100).toFixed(0)}% spread across ${vals.length} reps; possible background activity, thermal tail, or display wake).`,
                keys: [sample.pointKey]
              });
            }
          }
        }
      }
      const t0s = grp.map((r) => r.t0).filter(isNum);
      if (t0s.length >= 2 && (Math.max(...t0s) - Math.min(...t0s)) > 6.0) {
        list.push({
          severity: "warning",
          code: "thermal_drift",
          title: `Starting temperature spread on ${sample.pointLabel} (${sample.workload})`,
          detail: `T0 varied from ${Math.min(...t0s).toFixed(1)} °C to ${Math.max(...t0s).toFixed(1)} °C (Δ=${(Math.max(...t0s) - Math.min(...t0s)).toFixed(1)} °C).`,
          keys: [sample.pointKey]
        });
      }
    }

    const byGpuDpm = new Map();
    for (const r of ds.runs) {
      if ((r.workload === "idle" || r.workload === "burst") && isNum(r.gpu_w)) {
        const dpm = r.gpu_dpm || "unknown";
        if (!byGpuDpm.has(dpm)) byGpuDpm.set(dpm, []);
        byGpuDpm.get(dpm).push(r);
      }
    }
    for (const [dpm, grp] of byGpuDpm.entries()) {
      const vals = grp.map((r) => r.gpu_w).filter(isNum);
      if (vals.length >= 2) {
        const mn = Math.min(...vals), mx = Math.max(...vals);
        if (mn > 0 && mx / mn > 1.35 && (mx - mn) > 5.0 && !ds.meta.gpu_is_soc) {
          list.push({
            severity: "warning",
            code: "gpu_regime_shift",
            title: `GPU power regime shift under DPM='${dpm}'`,
            detail: `Idle/burst AMDGPU power jumped between ${mn.toFixed(1)} W and ${mx.toFixed(1)} W (likely monitor DPMS wake/sleep transition or screen activity mid-run).`,
            keys: Array.from(new Set(grp.filter((r) => r.gpu_w > mn * 1.25).map((r) => r.pointKey)))
          });
        }
      }
    }

    const hasBat = ds.runs.some((r) => isNum(r.bat_w));
    if (ds.meta.ac_online === true && !hasBat) {
      list.push({
        severity: "info",
        code: "ac_only",
        title: "Measured on AC mains (no battery telemetry)",
        detail: "RAPL/PPT excludes external platform overhead (display, RAM, VRM, Wi-Fi, SSD). Open Battery Lab to simulate net battery draw.",
        keys: []
      });
    }

    return list;
  }

  // ---------------------------------------------------------------------------
  // Metric Accessors & Normalization
  // ---------------------------------------------------------------------------
  function getEnergyRaw(r, basis) {
    if (basis === "battery") return isNum(r.bat_j) ? r.bat_j : null;
    if (basis === "total") return isNum(r.total_j) ? r.total_j : null;
    return isNum(r.rapl_j) ? r.rapl_j : null;
  }

  function getPowerRaw(r, basis) {
    if (basis === "battery") return isNum(r.bat_w) ? r.bat_w : null;
    if (basis === "total") return isNum(r.total_w) ? r.total_w : null;
    return isNum(r.rapl_w) ? r.rapl_w : null;
  }

  function getPerfX(r) {
    if (r.workload === "burst") return isNum(r.p95) ? r.p95 : null;
    if (r.workload === "st" || r.workload === "mt") return isNum(r.dur_s) ? r.dur_s : null;
    return null;
  }

  function totalWorkUnitsForRun(ds, r) {
    if (r.workload === "burst") {
      const bu = isNum(r.units) ? r.units : ds.cal.burst_units;
      const ch = isNum(r.chunks) ? r.chunks : null;
      return (bu && ch) ? bu * ch : null;
    }
    if (r.workload === "st" || r.workload === "mt") {
      const u = isNum(r.units) ? r.units : ds.cal.work_units;
      const w = isNum(r.workers) ? r.workers : (r.workload === "st" ? 1 : (ds.meta.cpu_count || 1));
      return (u && w) ? u * w : null;
    }
    return null;
  }

  function normFactorEnergy(ds, r, normalized) {
    if (!normalized || r.workload === "idle") return 1.0;
    const totalUnits = totalWorkUnitsForRun(ds, r);
    if (!totalUnits || totalUnits <= 0) return 1.0;
    const ref = r.workload === "burst" ? 10000.0 : 100000.0;
    return ref / totalUnits;
  }

  function normFactorTime(ds, r, normalized) {
    if (!normalized) return 1.0;
    if (r.workload === "burst") {
      const bu = isNum(r.units) ? r.units : ds.cal.burst_units;
      return bu && bu > 0 ? (200.0 / bu) : 1.0;
    }
    if (r.workload === "st" || r.workload === "mt") {
      const u = isNum(r.units) ? r.units : ds.cal.work_units;
      return u && u > 0 ? (100000.0 / u) : 1.0;
    }
    return 1.0;
  }

  function basisLabel(ds, basis) {
    if (basis === "battery") return "Battery";
    if (basis === "total") return ds && ds.meta.gpu_is_soc ? "SoC (RAPL)" : "Total CPU+GPU";
    return "RAPL CPU";
  }

  function groupPoints(ds, workload) {
    const order = [];
    const map = new Map();
    for (const r of ds.runs) {
      if (r.workload !== workload) continue;
      if (!map.has(r.pointKey)) {
        map.set(r.pointKey, []);
        order.push(r.pointKey);
      }
      map.get(r.pointKey).push(r);
    }
    return order.map((key) => {
      const runs = map.get(key);
      const first = runs[0];
      return {
        key,
        label: first.pointLabel,
        profile: first.profile,
        condition: first.condition,
        cap_mhz: first.cap_mhz,
        min_mhz: first.min_mhz,
        boost: first.boost,
        epp: first.epp,
        gov: first.gov,
        gpu_dpm: first.gpu_dpm,
        runs
      };
    });
  }

  function getFilteredDatasets() {
    if (state.kindFilter === "all") return state.datasets;
    return state.datasets.filter((d) => classifyRunKind(d).kind === state.kindFilter);
  }

  function getPrimaryDataset() {
    const exact = state.datasets.find((d) => d.uid === state.primaryUid);
    if (exact) return exact;
    const filtered = getFilteredDatasets();
    if (filtered.length) return filtered[filtered.length - 1];
    return state.datasets[0] || null;
  }

  // ---------------------------------------------------------------------------
  // Fleet Analytics & Actionable Verdict Engine
  // ---------------------------------------------------------------------------
  function analyzeComputeWorkload(ds, wl, preferredBasis) {
    const basis = preferredBasis || (ds.meta.gpu_is_soc ? "rapl" : "total");
    const pts = groupPoints(ds, wl).map((g) => {
      const eMed = median(g.runs.map((r) => getEnergyRaw(r, basis)));
      const eNorm = median(g.runs.map((r) => {
        const e = getEnergyRaw(r, basis);
        return isNum(e) ? e * normFactorEnergy(ds, r, true) : null;
      }));
      const tMed = median(g.runs.map((r) => getPerfX(r)));
      const tNorm = median(g.runs.map((r) => {
        const p = getPerfX(r);
        return isNum(p) ? p * normFactorTime(ds, r, true) : null;
      }));
      const tmaxMed = median(g.runs.map((r) => r.tmax));
      const fMed = median(g.runs.map((r) => wl === "mt" ? r.fmean : r.fpeak));
      const edp = (isNum(eMed) && isNum(tMed)) ? eMed * tMed : null;
      return { g, eMed, eNorm, tMed, tNorm, tmaxMed, fMed, edp };
    }).filter((x) => isNum(x.eMed) && isNum(x.tMed));

    if (!pts.length) return null;

    const byEnergy = pts.slice().sort((a, b) => a.eMed - b.eMed);
    const byEdp = pts.slice().sort((a, b) => (a.edp ?? Infinity) - (b.edp ?? Infinity));
    const bySpeed = pts.slice().sort((a, b) => a.tMed - b.tMed);
    const byTemp = pts.filter((p) => isNum(p.tmaxMed)).sort((a, b) => a.tmaxMed - b.tmaxMed);

    let refPoint = pts.find((p) => p.g.condition === "boost" || p.g.condition === "off");
    if (!refPoint) refPoint = pts.slice().sort((a, b) => (b.g.cap_mhz || 0) - (a.g.cap_mhz || 0))[0];

    const sweet = byEdp[0];
    const minE = byEnergy[0];
    const fastest = bySpeed[0];
    const coolest = byTemp[0] || null;

    const sweetVsRefEnergyPct = (refPoint && refPoint.eMed > 0)
      ? ((sweet.eMed - refPoint.eMed) / refPoint.eMed) * 100
      : null;
    const sweetVsRefTimePct = (refPoint && refPoint.tMed > 0)
      ? ((sweet.tMed - refPoint.tMed) / refPoint.tMed) * 100
      : null;
    const sweetVsRefTempDelta = (refPoint && isNum(refPoint.tmaxMed) && isNum(sweet.tmaxMed))
      ? (sweet.tmaxMed - refPoint.tmaxMed)
      : null;

    return {
      basis,
      pts,
      sweet,
      minE,
      fastest,
      coolest,
      refPoint,
      sweetVsRefEnergyPct,
      sweetVsRefTimePct,
      sweetVsRefTempDelta
    };
  }

  function analyzeGpuSweepDataset(ds) {
    const basis = ds.meta.gpu_is_soc ? "rapl" : "total";
    const idlePts = groupPoints(ds, "idle");
    const burstPts = groupPoints(ds, "burst");

    function matchDpm(pts, level) {
      return pts.filter((g) => g.gpu_dpm === level || String(g.condition || "").includes(`gpu:${level}`));
    }

    const idleAutoRuns = matchDpm(idlePts, "auto").flatMap((g) => g.runs);
    const idleLowRuns = matchDpm(idlePts, "low").flatMap((g) => g.runs);
    const burstAutoRuns = matchDpm(burstPts, "auto").flatMap((g) => g.runs);
    const burstLowRuns = matchDpm(burstPts, "low").flatMap((g) => g.runs);

    if (!idleAutoRuns.length && !idleLowRuns.length) return null;

    const idleAutoTotW = median(idleAutoRuns.map((r) => getPowerRaw(r, basis)));
    const idleLowTotW = median(idleLowRuns.map((r) => getPowerRaw(r, basis)));
    const idleAutoGpuW = median(idleAutoRuns.map((r) => r.gpu_w));
    const idleLowGpuW = median(idleLowRuns.map((r) => r.gpu_w));
    const idleAutoBatW = median(idleAutoRuns.map((r) => r.bat_w));
    const idleLowBatW = median(idleLowRuns.map((r) => r.bat_w));

    const idleDeltaTotW = (isNum(idleAutoTotW) && isNum(idleLowTotW)) ? (idleLowTotW - idleAutoTotW) : null;
    const idleDeltaGpuW = (isNum(idleAutoGpuW) && isNum(idleLowGpuW)) ? (idleLowGpuW - idleAutoGpuW) : null;
    const idleDeltaBatW = (isNum(idleAutoBatW) && isNum(idleLowBatW)) ? (idleLowBatW - idleAutoBatW) : null;

    const burstAutoE = median(burstAutoRuns.map((r) => getEnergyRaw(r, basis)));
    const burstLowE = median(burstLowRuns.map((r) => getEnergyRaw(r, basis)));
    const burstDeltaE = (isNum(burstAutoE) && isNum(burstLowE)) ? (burstLowE - burstAutoE) : null;

    const burstAutoP50 = median(burstAutoRuns.map((r) => r.p50));
    const burstLowP50 = median(burstLowRuns.map((r) => r.p50));
    const burstAutoP95 = median(burstAutoRuns.map((r) => r.p95));
    const burstLowP95 = median(burstLowRuns.map((r) => r.p95));
    const burstAutoMax = median(burstAutoRuns.map((r) => r.lmax));
    const burstLowMax = median(burstLowRuns.map((r) => r.lmax));
    const burstDeltaP95 = (isNum(burstAutoP95) && isNum(burstLowP95)) ? (burstLowP95 - burstAutoP95) : null;

    const netIdleDelta = isNum(idleDeltaTotW) ? idleDeltaTotW : idleDeltaGpuW;
    let verdictTone = "info";
    let verdictTitle = "Minimal GPU idle savings — keep DPM 'auto'";
    if (isNum(netIdleDelta)) {
      if (netIdleDelta <= -1.0 && (!isNum(burstDeltaP95) || burstDeltaP95 <= 25.0)) {
        verdictTone = "success";
        verdictTitle = `Force DPM 'low' in power-saver (saves ${Math.abs(netIdleDelta).toFixed(2)} W idle)`;
      } else if (netIdleDelta <= -0.3) {
        verdictTone = "info";
        verdictTitle = `Small idle gain (${netIdleDelta.toFixed(2)} W) with ${isNum(burstDeltaP95) && burstDeltaP95 > 5 ? `+${burstDeltaP95.toFixed(1)} ms p95` : "low latency impact"}`;
      } else if (netIdleDelta > 0.2) {
        verdictTone = "warning";
        verdictTitle = `DPM 'low' drew +${netIdleDelta.toFixed(2)} W more idle — keep 'auto'`;
      } else {
        verdictTone = "info";
        verdictTitle = `Negligible idle difference (${netIdleDelta >= 0 ? "+" : ""}${netIdleDelta.toFixed(2)} W) — 'auto' already drops clocks`;
      }
    }

    return {
      ds,
      basis,
      idleAutoTotW,
      idleLowTotW,
      idleAutoGpuW,
      idleLowGpuW,
      idleAutoBatW,
      idleLowBatW,
      idleDeltaTotW,
      idleDeltaGpuW,
      idleDeltaBatW,
      burstAutoE,
      burstLowE,
      burstDeltaE,
      burstAutoP50,
      burstLowP50,
      burstAutoP95,
      burstLowP95,
      burstAutoMax,
      burstLowMax,
      burstDeltaP95,
      verdictTone,
      verdictTitle
    };
  }

  function computeHostVerdict(host, hostDatasets) {
    const sorted = hostDatasets.slice().sort((a, b) => String(a.meta.timestamp).localeCompare(String(b.meta.timestamp)));
    const cpuSweeps = sorted.filter((d) => classifyRunKind(d).kind === "cpu-sweep");
    const gpuSweeps = sorted.filter((d) => classifyRunKind(d).kind === "gpu-sweep");
    const abRuns = sorted.filter((d) => classifyRunKind(d).kind === "ab");

    const latestCpu = cpuSweeps.length ? cpuSweeps[cpuSweeps.length - 1] : null;
    const latestCpuBat = cpuSweeps.filter((d) => powerSourceLabel(d) === "BAT").slice(-1)[0] || null;
    const latestCpuAc = cpuSweeps.filter((d) => powerSourceLabel(d) === "AC").slice(-1)[0] || null;
    const latestGpu = gpuSweeps.length ? gpuSweeps[gpuSweeps.length - 1] : null;
    const latestAb = abRuns.length ? abRuns[abRuns.length - 1] : null;

    const primaryCompute = latestCpu || latestAb || sorted[sorted.length - 1] || null;
    const stAnalysis = primaryCompute ? analyzeComputeWorkload(primaryCompute, "st") : null;
    const mtAnalysis = primaryCompute ? analyzeComputeWorkload(primaryCompute, "mt") : null;
    const batStAnalysis = latestCpuBat ? analyzeComputeWorkload(latestCpuBat, "st", "battery") : null;
    const acStAnalysis = latestCpuAc ? analyzeComputeWorkload(latestCpuAc, "st") : null;
    const gpuAnalysis = latestGpu ? analyzeGpuSweepDataset(latestGpu) : null;

    const idleSummary = primaryCompute ? (() => {
      const b = primaryCompute.meta.gpu_is_soc ? "rapl" : "total";
      const pts = groupPoints(primaryCompute, "idle").map((g) => ({
        g,
        w: median(g.runs.map((r) => getPowerRaw(r, b)))
      })).filter((x) => isNum(x.w)).sort((a, b2) => a.w - b2.w);
      return pts[0] || null;
    })() : null;

    let stabilityPct = null;
    if (cpuSweeps.length >= 2) {
      const eNorms = cpuSweeps.map((d) => {
        const a = analyzeComputeWorkload(d, "st");
        return a ? a.sweet.eNorm : null;
      }).filter(isNum);
      if (eNorms.length >= 2 && Math.min(...eNorms) > 0) {
        stabilityPct = ((Math.max(...eNorms) - Math.min(...eNorms)) / median(eNorms)) * 100;
      }
    }

    const recommendations = [];
    if (stAnalysis && mtAnalysis) {
      recommendations.push(
        `ST Sweet Spot: ${stAnalysis.sweet.g.label} (${stAnalysis.sweet.g.cap_mhz || "?"} MHz)` +
        (isNum(stAnalysis.sweetVsRefEnergyPct) ? `, ${fmtDelta(stAnalysis.sweetVsRefEnergyPct)} energy vs ${stAnalysis.refPoint.g.label}` : "")
      );
      recommendations.push(
        `MT Sweet Spot: ${mtAnalysis.sweet.g.label} (${mtAnalysis.sweet.g.cap_mhz || "?"} MHz)` +
        (isNum(mtAnalysis.sweetVsRefTempDelta) ? `, ${mtAnalysis.sweetVsRefTempDelta >= 0 ? "+" : ""}${mtAnalysis.sweetVsRefTempDelta.toFixed(1)} °C peak vs ${mtAnalysis.refPoint.g.label}` : "")
      );
    }
    if (batStAnalysis && acStAnalysis) {
      recommendations.push(
        `Battery (measured net): best at ${batStAnalysis.sweet.g.label} (${fmt(batStAnalysis.sweet.eMed, 1)} J), AC best at ${acStAnalysis.sweet.g.label}`
      );
    }
    if (gpuAnalysis) {
      recommendations.push(gpuAnalysis.verdictTitle);
    }

    const totalWarnings = sorted.reduce((acc, d) => acc + d.anomalies.filter((a) => a.severity === "warning").length, 0);

    return {
      hostname: host,
      datasets: sorted,
      cpuSweeps,
      gpuSweeps,
      abRuns,
      latestCpu,
      latestCpuBat,
      latestCpuAc,
      latestGpu,
      latestAb,
      primaryCompute,
      isSoc: primaryCompute ? Boolean(primaryCompute.meta.gpu_is_soc) : false,
      cpuCount: primaryCompute ? primaryCompute.meta.cpu_count : null,
      stAnalysis,
      mtAnalysis,
      batStAnalysis,
      acStAnalysis,
      gpuAnalysis,
      idleSummary,
      stabilityPct,
      totalWarnings,
      recommendations
    };
  }

  function computeFleetSummary(datasets) {
    const byHost = new Map();
    for (const ds of datasets || []) {
      const host = (ds.meta && ds.meta.hostname) || "unknown";
      if (!byHost.has(host)) byHost.set(host, []);
      byHost.get(host).push(ds);
    }
    return Array.from(byHost.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([host, list]) => computeHostVerdict(host, list));
  }

  function bucketCapMhz(capMhz) {
    return isNum(capMhz) ? Math.round(capMhz / 25) * 25 : null;
  }

  function computeHostSpectrum(datasets, hostname, options) {
    const opts = options || {};
    const powerFilter = opts.powerFilter || "all";
    const workload = opts.workload === "mt" ? "mt" : "st";
    const basis = opts.basis || "total";
    const anchorMode = opts.anchorMode === "anchored" ? "anchored" : "normalized";

    const matchingSweeps = (datasets || [])
      .filter((d) => {
        if (!d || !d.meta || d.meta.hostname !== hostname) return false;
        if (classifyRunKind(d).kind !== "cpu-sweep") return false;
        if (powerFilter !== "all" && powerSourceLabel(d) !== powerFilter) return false;
        return d.runs.some((r) => r.workload === workload);
      })
      .sort((a, b) => String(a.meta.timestamp).localeCompare(String(b.meta.timestamp)));

    const sweepMeta = matchingSweeps.map((ds, idx) => {
      const burstByBucket = new Map();
      for (const bg of groupPoints(ds, "burst")) {
        const bk = bucketCapMhz(bg.cap_mhz);
        const bp95 = median(bg.runs.map((r) => r.p95));
        if (bk != null && isNum(bp95)) burstByBucket.set(bk, bp95);
      }

      const rawObs = [];
      for (const g of groupPoints(ds, workload)) {
        if (!isNum(g.cap_mhz)) continue;
        const eNorm = median(g.runs.map((r) => {
          const e = getEnergyRaw(r, basis);
          return isNum(e) ? e * normFactorEnergy(ds, r, true) : null;
        }));
        const tNorm = median(g.runs.map((r) => {
          const p = getPerfX(r);
          return isNum(p) ? p * normFactorTime(ds, r, true) : null;
        }));
        if (!isNum(eNorm) || !isNum(tNorm)) continue;
        const avgW = median(g.runs.map((r) => getPowerRaw(r, basis)));
        const fPeak = median(g.runs.map((r) => r.fpeak));
        const fMean = median(g.runs.map((r) => r.fmean));
        const tempStart = median(g.runs.map((r) => r.t0));
        const tempMax = median(g.runs.map((r) => r.tmax));
        const tempDelta = (isNum(tempStart) && isNum(tempMax)) ? (tempMax - tempStart) : null;
        const cooldownS = median(g.runs.map((r) => r.cool_s));
        const bk = bucketCapMhz(g.cap_mhz);
        const burstP95 = burstByBucket.has(bk) ? burstByBucket.get(bk) : null;
        rawObs.push({
          sweepUid: ds.uid,
          sweepLabel: shortTime(ds.meta.timestamp),
          filename: ds.filename,
          powerSrc: powerSourceLabel(ds),
          color: CHART_COLORS[idx % CHART_COLORS.length],
          bucket: bk,
          cap_mhz: g.cap_mhz,
          condition: g.condition,
          boost: g.boost,
          eNorm,
          tNorm,
          avgW,
          fPeak,
          fMean,
          tempStart,
          tempMax,
          tempDelta,
          cooldownS,
          burstP95
        });
      }

      const basePt = rawObs.find((o) => o.condition === "base")
        || rawObs.filter((o) => o.boost === 0).sort((a, b) => b.cap_mhz - a.cap_mhz)[0]
        || null;

      return {
        ds,
        uid: ds.uid,
        label: shortTime(ds.meta.timestamp),
        filename: ds.filename,
        powerSrc: powerSourceLabel(ds),
        color: CHART_COLORS[idx % CHART_COLORS.length],
        rawObs,
        basePt,
        driftPct: null,
        scaleE: 1.0,
        scaleT: 1.0
      };
    }).filter((s) => s.rawObs.length > 0);

    const refAnchor = sweepMeta.slice().reverse().find((s) => s.basePt && s.basePt.eNorm > 0 && s.basePt.tNorm > 0) || null;
    const drifts = [];
    for (const s of sweepMeta) {
      if (refAnchor && s.basePt && s.basePt.eNorm > 0 && s.basePt.tNorm > 0) {
        s.driftPct = ((s.basePt.eNorm - refAnchor.basePt.eNorm) / refAnchor.basePt.eNorm) * 100;
        drifts.push(Math.abs(s.driftPct));
        if (anchorMode === "anchored") {
          s.scaleE = refAnchor.basePt.eNorm / s.basePt.eNorm;
          s.scaleT = refAnchor.basePt.tNorm / s.basePt.tNorm;
        }
      }
      for (const o of s.rawObs) {
        o.eNormAdj = o.eNorm * s.scaleE;
        o.tNormAdj = o.tNorm * s.scaleT;
        o.edpAdj = o.eNormAdj * o.tNormAdj;
      }
    }
    const maxAnchorDriftPct = drifts.length >= 2 ? Math.max(...drifts) : (drifts[0] || 0);

    const buckets = new Map();
    for (const s of sweepMeta) {
      for (const o of s.rawObs) {
        if (!buckets.has(o.bucket)) buckets.set(o.bucket, []);
        buckets.get(o.bucket).push(o);
      }
    }

    const points = Array.from(buckets.entries()).map(([, obs]) => {
      const eVals = obs.map((o) => o.eNormAdj).filter(isNum);
      const tVals = obs.map((o) => o.tNormAdj).filter(isNum);
      const cap_mhz = Math.round(median(obs.map((o) => o.cap_mhz)));
      const eNorm = median(eVals);
      const tNorm = median(tVals);
      const edpNorm = (isNum(eNorm) && isNum(tNorm)) ? (eNorm * tNorm) : null;
      const avgW = median(obs.map((o) => o.avgW));
      const fPeak = median(obs.map((o) => o.fPeak));
      const fMean = median(obs.map((o) => o.fMean));
      const tempStart = median(obs.map((o) => o.tempStart));
      const tempMax = median(obs.map((o) => o.tempMax));
      const tempDelta = median(obs.map((o) => o.tempDelta));
      const cooldownS = median(obs.map((o) => o.cooldownS));
      const burstP95 = median(obs.map((o) => o.burstP95));
      const boostVals = obs.map((o) => o.boost).filter((b) => b === 0 || b === 1);
      const boost = boostVals.length ? Math.max(...boostVals) : null;
      const namedCond = obs.find((o) => o.condition === "nonlin" || o.condition === "base" || o.condition === "boost");
      const label = namedCond ? namedCond.condition : `${cap_mhz}MHz`;
      return {
        bucket: bucketCapMhz(cap_mhz),
        cap_mhz,
        label,
        boost,
        eNorm,
        tNorm,
        edpNorm,
        avgW,
        fPeak,
        fMean,
        capGapMhz: isNum(fPeak) ? (cap_mhz - fPeak) : null,
        tempStart,
        tempMax,
        tempDelta,
        cooldownS,
        burstP95,
        eMin: eVals.length ? Math.min(...eVals) : eNorm,
        eMax: eVals.length ? Math.max(...eVals) : eNorm,
        obs
      };
    }).sort((a, b) => a.cap_mhz - b.cap_mhz);

    const basePtNamed = points.find((p) => p.label === "base")
      || points.filter((p) => p.boost === 0).slice(-1)[0]
      || null;
    const baseCapMhz = basePtNamed ? basePtNamed.cap_mhz : null;

    const minEnergyPt = points.slice().sort((a, b) => a.eNorm - b.eNorm)[0] || null;
    const minEdpPt = points.slice().sort((a, b) => (a.edpNorm ?? Infinity) - (b.edpNorm ?? Infinity))[0] || null;
    const bestPerfPt = points.slice().sort((a, b) => a.tNorm - b.tNorm)[0] || null;

    let voltageCliff = null;
    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1];
      const next = points[i];
      if (isNum(baseCapMhz) && next.cap_mhz <= baseCapMhz) continue;
      if (!isNum(prev.eNorm) || !isNum(next.eNorm) || prev.eNorm <= 0 || next.eNorm <= prev.eNorm) continue;
      const energyJumpPct = ((next.eNorm - prev.eNorm) / prev.eNorm) * 100;
      const timeGainPct = prev.tNorm > 0 ? ((prev.tNorm - next.tNorm) / prev.tNorm) * 100 : 0;
      const tempJumpC = (isNum(next.tempMax) && isNum(prev.tempMax)) ? (next.tempMax - prev.tempMax) : null;
      if (energyJumpPct >= 8 && timeGainPct < 12) {
        if (!voltageCliff || energyJumpPct > voltageCliff.energyJumpPct) {
          voltageCliff = { fromPt: prev, toPt: next, energyJumpPct, timeGainPct, tempJumpC };
        }
      }
    }

    return {
      hostname,
      workload,
      basis,
      powerFilter,
      anchorMode,
      sweeps: sweepMeta.map((s) => ({
        uid: s.uid,
        label: s.label,
        filename: s.filename,
        powerSrc: s.powerSrc,
        color: s.color,
        driftPct: s.driftPct,
        scaleE: s.scaleE,
        count: s.rawObs.length
      })),
      points,
      baseCapMhz,
      maxAnchorDriftPct,
      minEnergyPt,
      minEdpPt,
      bestPerfPt,
      voltageCliff
    };
  }

  function computeAcBatComparison(datasets, hostname, workload) {
    const wl = workload === "mt" ? "mt" : "st";
    const ac = computeHostSpectrum(datasets, hostname, { powerFilter: "AC", workload: wl, basis: "rapl", anchorMode: "normalized" });
    const bat = computeHostSpectrum(datasets, hostname, { powerFilter: "BAT", workload: wl, basis: "rapl", anchorMode: "normalized" });
    const byBucket = new Map();
    for (const p of ac.points) {
      byBucket.set(p.bucket, { bucket: p.bucket, cap_mhz: p.cap_mhz, label: p.label, ac: p, bat: null });
    }
    for (const p of bat.points) {
      if (!byBucket.has(p.bucket)) byBucket.set(p.bucket, { bucket: p.bucket, cap_mhz: p.cap_mhz, label: p.label, ac: null, bat: p });
      else byBucket.get(p.bucket).bat = p;
    }
    const paired = Array.from(byBucket.values())
      .sort((a, b) => a.cap_mhz - b.cap_mhz)
      .map((row) => {
        const freqDeltaMhz = (row.ac && row.bat && isNum(row.ac.fPeak) && isNum(row.bat.fPeak)) ? (row.bat.fPeak - row.ac.fPeak) : null;
        const energyDeltaPct = (row.ac && row.bat && row.ac.eNorm > 0) ? ((row.bat.eNorm - row.ac.eNorm) / row.ac.eNorm) * 100 : null;
        const timeDeltaPct = (row.ac && row.bat && row.ac.tNorm > 0) ? ((row.bat.tNorm - row.ac.tNorm) / row.ac.tNorm) * 100 : null;
        const tempDeltaC = (row.ac && row.bat && isNum(row.ac.tempMax) && isNum(row.bat.tempMax)) ? (row.bat.tempMax - row.ac.tempMax) : null;
        return Object.assign(row, { freqDeltaMhz, energyDeltaPct, timeDeltaPct, tempDeltaC });
      });

    return {
      hostname,
      workload: wl,
      available: ac.points.length > 0 && bat.points.length > 0,
      ac,
      bat,
      paired
    };
  }

  function computeTuningAdvice(datasets, hostname, constraints) {
    const cfg = Object.assign({
      psMaxTemp: 50,
      balMaxTemp: 65,
      perfMaxTemp: 85,
      objective: "edp",
      avoidCliff: true
    }, constraints || {});

    const hostSweeps = (datasets || []).filter((d) => d.meta && d.meta.hostname === hostname && classifyRunKind(d).kind === "cpu-sweep");
    const hasAc = hostSweeps.some((d) => powerSourceLabel(d) === "AC");
    const hasBat = hostSweeps.some((d) => powerSourceLabel(d) === "BAT");
    const psPower = (hasAc && hasBat) ? "BAT" : "all";
    const acPower = (hasAc && hasBat) ? "AC" : "all";

    function buildCandidates(powerSrc) {
      const stSpec = computeHostSpectrum(datasets, hostname, { powerFilter: powerSrc, workload: "st", basis: "rapl", anchorMode: "anchored" });
      const mtSpec = computeHostSpectrum(datasets, hostname, { powerFilter: powerSrc, workload: "mt", basis: "rapl", anchorMode: "anchored" });
      const map = new Map();
      for (const p of stSpec.points) {
        map.set(p.bucket, { bucket: p.bucket, cap_mhz: p.cap_mhz, label: p.label, boost: p.boost, st: p, mt: null });
      }
      for (const p of mtSpec.points) {
        if (!map.has(p.bucket)) map.set(p.bucket, { bucket: p.bucket, cap_mhz: p.cap_mhz, label: p.label, boost: p.boost, st: null, mt: p });
        else {
          const cur = map.get(p.bucket);
          cur.mt = p;
          if (cur.boost == null) cur.boost = p.boost;
        }
      }
      const list = Array.from(map.values()).sort((a, b) => a.cap_mhz - b.cap_mhz);
      const baseCap = stSpec.baseCapMhz || mtSpec.baseCapMhz;
      return { list, baseCap, stSpec, mtSpec };
    }

    const psData = buildCandidates(psPower);
    const acData = (acPower === psPower) ? psData : buildCandidates(acPower);
    const baseCapMhz = acData.baseCap || psData.baseCap;

    function scoreList(cands) {
      const stEs = cands.map((c) => c.st && c.st.eNorm).filter(isNum);
      const mtEs = cands.map((c) => c.mt && c.mt.eNorm).filter(isNum);
      const stEdps = cands.map((c) => c.st && c.st.edpNorm).filter(isNum);
      const mtEdps = cands.map((c) => c.mt && c.mt.edpNorm).filter(isNum);
      const minStE = stEs.length ? Math.min(...stEs) : 1;
      const minMtE = mtEs.length ? Math.min(...mtEs) : 1;
      const minStEdp = stEdps.length ? Math.min(...stEdps) : 1;
      const minMtEdp = mtEdps.length ? Math.min(...mtEdps) : 1;
      return (c) => {
        if (cfg.objective === "energy") {
          return (c.mt ? c.mt.eNorm / minMtE : 1) + (c.st ? c.st.eNorm / minStE : 1);
        }
        return (c.mt ? c.mt.edpNorm / minMtEdp : 1) + (c.st ? c.st.edpNorm / minStEdp : 1);
      };
    }

    function nonDominatedBoostOff(list) {
      const boostOff = list.filter((c) => c.boost === 0 || (isNum(baseCapMhz) && c.cap_mhz <= baseCapMhz));
      return boostOff.filter((c) => !boostOff.some((h) => {
        if (h.cap_mhz <= c.cap_mhz) return false;
        const fasterMt = h.mt && c.mt ? h.mt.tNorm <= c.mt.tNorm : true;
        const fasterSt = h.st && c.st ? h.st.tNorm <= c.st.tNorm : true;
        const leMtE = h.mt && c.mt ? h.mt.eNorm <= c.mt.eNorm * 1.01 : true;
        const leStE = h.st && c.st ? h.st.eNorm <= c.st.eNorm * 1.01 : true;
        return fasterMt && fasterSt && leMtE && leStE;
      }));
    }

    const psNonDom = nonDominatedBoostOff(psData.list);
    const psPoolBase = psNonDom.length ? psNonDom : psData.list;
    const psWithinTemp = psPoolBase.filter((c) => !c.mt || !isNum(c.mt.tempMax) || c.mt.tempMax <= cfg.psMaxTemp);
    const psPool = psWithinTemp.length ? psWithinTemp : psPoolBase.slice().sort((a, b) => ((a.mt && a.mt.tempMax) || 999) - ((b.mt && b.mt.tempMax) || 999)).slice(0, 1);
    const scorePs = scoreList(psPool);
    const powerSaver = psPool.slice().sort((a, b) => scorePs(a) - scorePs(b))[0] || null;

    const acBoostOff = acData.list.filter((c) => c.boost === 0 || (isNum(baseCapMhz) && c.cap_mhz <= baseCapMhz));
    const balNonDom = nonDominatedBoostOff(acData.list);
    const balBasePool = balNonDom.length ? balNonDom : (acBoostOff.length ? acBoostOff : acData.list);
    const balTempOk = balBasePool.filter((c) => (!c.mt || !isNum(c.mt.tempMax) || c.mt.tempMax <= cfg.balMaxTemp) && (!powerSaver || c.cap_mhz >= powerSaver.cap_mhz));
    const balPool = balTempOk.length ? balTempOk : (balBasePool.filter((c) => !powerSaver || c.cap_mhz >= powerSaver.cap_mhz).length ? balBasePool.filter((c) => !powerSaver || c.cap_mhz >= powerSaver.cap_mhz) : balBasePool);
    const scoreBal = scoreList(balPool);
    const balanced = balPool.slice().sort((a, b) => scoreBal(a) - scoreBal(b))[0] || powerSaver;

    const perfTempOk = acData.list.filter((c) => !c.mt || !isNum(c.mt.tempMax) || c.mt.tempMax <= cfg.perfMaxTemp);
    const perfPool = perfTempOk.length ? perfTempOk : acData.list.slice().sort((a, b) => ((a.mt && a.mt.tempMax) || 999) - ((b.mt && b.mt.tempMax) || 999)).slice(0, 1);
    const maxBoostCand = acData.list.slice(-1)[0] || perfPool[perfPool.length - 1] || null;
    const minStT = Math.min(...acData.list.map((c) => c.st && c.st.tNorm).filter(isNum));
    const minMtT = Math.min(...acData.list.map((c) => c.mt && c.mt.tNorm).filter(isNum));
    let performance = perfPool.slice().sort((a, b) => {
      const ta = (a.st ? a.st.tNorm / minStT : 1) + (a.mt ? a.mt.tNorm / minMtT : 1);
      const tb = (b.st ? b.st.tNorm / minStT : 1) + (b.mt ? b.mt.tNorm / minMtT : 1);
      return ta - tb;
    })[0] || null;

    let cliffAvoidedInfo = null;
    if (cfg.avoidCliff && maxBoostCand && perfPool.length >= 2) {
      const cappedCands = perfPool.filter((c) => c.cap_mhz < maxBoostCand.cap_mhz && (!balanced || c.cap_mhz >= balanced.cap_mhz));
      const cliffWinners = cappedCands.filter((c) => {
        const stClose = (!c.st || !isNum(minStT)) ? true : (c.st.tNorm / minStT <= 1.04);
        const mtClose = (!c.mt || !isNum(minMtT)) ? true : (c.mt.tNorm / minMtT <= 1.04);
        const stCut = (c.st && maxBoostCand.st && maxBoostCand.st.eNorm > 0) ? ((maxBoostCand.st.eNorm - c.st.eNorm) / maxBoostCand.st.eNorm) * 100 : 0;
        const mtCut = (c.mt && maxBoostCand.mt && maxBoostCand.mt.eNorm > 0) ? ((maxBoostCand.mt.eNorm - c.mt.eNorm) / maxBoostCand.mt.eNorm) * 100 : 0;
        return (stClose || mtClose) && (stCut >= 10 || mtCut >= 10);
      });
      if (cliffWinners.length) {
        const scorePerf = scoreList(cliffWinners);
        performance = cliffWinners.slice().sort((a, b) => scorePerf(a) - scorePerf(b))[0];
        const stCut = (performance.st && maxBoostCand.st && maxBoostCand.st.eNorm > 0) ? ((maxBoostCand.st.eNorm - performance.st.eNorm) / maxBoostCand.st.eNorm) * 100 : null;
        const mtCut = (performance.mt && maxBoostCand.mt && maxBoostCand.mt.eNorm > 0) ? ((maxBoostCand.mt.eNorm - performance.mt.eNorm) / maxBoostCand.mt.eNorm) * 100 : null;
        cliffAvoidedInfo = { stCutPct: stCut, mtCutPct: mtCut, maxCapMhz: maxBoostCand.cap_mhz };
      }
    }

    const gpuSweeps = (datasets || [])
      .filter((d) => d.meta && d.meta.hostname === hostname && classifyRunKind(d).kind === "gpu-sweep")
      .sort((a, b) => String(a.meta.timestamp).localeCompare(String(b.meta.timestamp)));
    const latestGpu = gpuSweeps.slice(-1)[0] || null;
    const gpuRes = latestGpu ? analyzeGpuSweepDataset(latestGpu) : null;
    let gpuPs = "none", gpuBal = "none", gpuPerf = "none";
    let gpuReason = "No GPU sweep recorded for this host.";
    if (gpuRes) {
      const netIdleDelta = isNum(gpuRes.idleDeltaTotW) ? gpuRes.idleDeltaTotW : gpuRes.idleDeltaGpuW;
      const burstDeltaPct = (isNum(gpuRes.burstAutoE) && gpuRes.burstAutoE > 0 && isNum(gpuRes.burstDeltaE))
        ? (gpuRes.burstDeltaE / gpuRes.burstAutoE) * 100
        : null;
      const idleWin = isNum(netIdleDelta) && netIdleDelta <= -2.0;
      const burstWin = isNum(burstDeltaPct) && burstDeltaPct <= -10 && (!isNum(gpuRes.burstDeltaP95) || gpuRes.burstDeltaP95 <= 2.0);
      if (idleWin || burstWin) {
        gpuPs = "low";
        gpuBal = "auto";
        gpuPerf = "auto";
        if (idleWin) {
          gpuReason = `DPM 'low' saves ${Math.abs(netIdleDelta).toFixed(2)} W continuous idle power with ${isNum(gpuRes.burstDeltaP95) ? `${gpuRes.burstDeltaP95 >= 0 ? "+" : ""}${gpuRes.burstDeltaP95.toFixed(1)} ms` : "no"} burst p95 change.`;
        } else {
          gpuReason = `DPM 'low' cuts burst RAPL energy by ${Math.abs(burstDeltaPct).toFixed(1)}% with ${isNum(gpuRes.burstDeltaP95) ? `${gpuRes.burstDeltaP95 >= 0 ? "+" : ""}${gpuRes.burstDeltaP95.toFixed(1)} ms` : "no"} burst latency penalty.`;
        }
      } else {
        gpuReason = `DPM 'low' yielded negligible savings (${isNum(netIdleDelta) ? `${netIdleDelta >= 0 ? "+" : ""}${netIdleDelta.toFixed(2)} W idle` : "n/a"}); leave GPU untouched ('none').`;
      }
    }

    const freqVal = (cand, isBoostOffBaseDefault, isUnlockedPerfDefault) => {
      if (!cand) return "none";
      if (isBoostOffBaseDefault && cand.label === "base") return "none";
      if (isUnlockedPerfDefault && maxBoostCand && cand.cap_mhz >= maxBoostCand.cap_mhz && cand.boost === 1) return "none";
      return String(Math.round(cand.cap_mhz) * 1000);
    };

    const psLimit = freqVal(powerSaver, false, false);
    const balLimit = freqVal(balanced, true, false);
    const perfLimit = freqVal(performance, false, true);
    const psBoostDis = (!powerSaver || powerSaver.boost !== 1) ? "yes" : "no";
    const balBoostDis = (!balanced || balanced.boost !== 1) ? "yes" : "no";
    const perfBoostDis = (performance && performance.boost === 1) ? "no" : "yes";

    const refMeta = (acData.stSpec.sweeps[0] ? datasets.find((d) => d.uid === acData.stSpec.sweeps[0].uid)?.meta : null) || {};
    const gpuLbl = Object.values(refMeta.gpu_labels || {})[0] || (refMeta.gpu_is_soc ? "Integrated APU GPU" : "Discrete AMDGPU");
    const confLines = [
      `# ==============================================================================`,
      `# power-saver-tuner Preset: ${hostname} (Generated by Spectrum Tuning Advisor)`,
      `# Objective : ${cfg.objective.toUpperCase()} | Temp limits: PS<=${cfg.psMaxTemp}C, BAL<=${cfg.balMaxTemp}C, PERF<=${cfg.perfMaxTemp}C`,
      `# GPU Model : ${gpuLbl}`,
      `# Install   : /etc/power-saver-tuner.conf`,
      `# ==============================================================================`,
      ``,
      `LIMIT_FREQ_POWER_SAVER=${psLimit}`,
      `LIMIT_FREQ_BALANCED=${balLimit}`,
      `LIMIT_FREQ_PERFORMANCE=${perfLimit}`,
      ``,
      `DISABLE_BOOST_POWER_SAVER=${psBoostDis}`,
      `DISABLE_BOOST_BALANCED=${balBoostDis}`,
      `DISABLE_BOOST_PERFORMANCE=${perfBoostDis}`,
      ``,
      `# ${gpuReason}`,
      `GPU_PERF_LEVEL_POWER_SAVER=${gpuPs}`,
      `GPU_PERF_LEVEL_BALANCED=${gpuBal}`,
      `GPU_PERF_LEVEL_PERFORMANCE=${gpuPerf}`,
      ``,
      `GPU_SCLK_LIMIT_POWER_SAVER=none`,
      `GPU_SCLK_LIMIT_BALANCED=none`,
      `GPU_SCLK_LIMIT_PERFORMANCE=none`,
      ``,
      `GPU_MCLK_LIMIT_POWER_SAVER=none`,
      `GPU_MCLK_LIMIT_BALANCED=none`,
      `GPU_MCLK_LIMIT_PERFORMANCE=none`,
      ``,
      `GPU_DEVICE_FILTER=all`
    ];

    return {
      hostname,
      objective: cfg.objective,
      baseCapMhz,
      psPower,
      acPower,
      powerSaver,
      balanced,
      performance,
      maxBoostCand,
      cliffAvoidedInfo,
      gpu: {
        powerSaver: gpuPs,
        balanced: gpuBal,
        performance: gpuPerf,
        reason: gpuReason
      },
      limits: {
        LIMIT_FREQ_POWER_SAVER: psLimit,
        LIMIT_FREQ_BALANCED: balLimit,
        LIMIT_FREQ_PERFORMANCE: perfLimit,
        DISABLE_BOOST_POWER_SAVER: psBoostDis,
        DISABLE_BOOST_BALANCED: balBoostDis,
        DISABLE_BOOST_PERFORMANCE: perfBoostDis,
        GPU_PERF_LEVEL_POWER_SAVER: gpuPs,
        GPU_PERF_LEVEL_BALANCED: gpuBal,
        GPU_PERF_LEVEL_PERFORMANCE: gpuPerf
      },
      confText: confLines.join("\n")
    };
  }

  // ---------------------------------------------------------------------------
  // Tooltip Management & Interactive Chart Helpers
  // ---------------------------------------------------------------------------
  function getTooltipEl() {
    return typeof document !== "undefined" ? document.getElementById("chart-tooltip") : null;
  }

  function showTooltip(evt, html, anchorEl) {
    const tooltipEl = getTooltipEl();
    if (!tooltipEl) return;
    tooltipEl.innerHTML = html;
    tooltipEl.classList.remove("hidden");
    const pad = 12;
    const rect = tooltipEl.getBoundingClientRect();
    let cx = evt && Number.isFinite(evt.clientX) ? evt.clientX : 0;
    let cy = evt && Number.isFinite(evt.clientY) ? evt.clientY : 0;
    if (cx === 0 && cy === 0 && anchorEl && anchorEl.getBoundingClientRect) {
      const ar = anchorEl.getBoundingClientRect();
      cx = ar.left + ar.width / 2;
      cy = ar.top + ar.height / 2;
    }
    let x = cx + pad;
    let y = cy + pad;
    if (x + rect.width > window.innerWidth - 8) x = Math.max(8, cx - rect.width - pad);
    if (y + rect.height > window.innerHeight - 8) y = Math.max(8, cy - rect.height - pad);
    tooltipEl.style.left = x + "px";
    tooltipEl.style.top = y + "px";
  }

  function hideTooltip() {
    const tooltipEl = getTooltipEl();
    if (tooltipEl) tooltipEl.classList.add("hidden");
  }

  let activeTermAnchor = null;
  let activeTermPinned = false;
  let termHoverHideTimer = null;

  function getTermPopoverEl() {
    return typeof document !== "undefined" ? document.getElementById("term-popover") : null;
  }

  function hideTermPopover() {
    if (termHoverHideTimer) {
      clearTimeout(termHoverHideTimer);
      termHoverHideTimer = null;
    }
    const pop = getTermPopoverEl();
    if (pop) pop.classList.add("hidden");
    if (activeTermAnchor) {
      activeTermAnchor.setAttribute("aria-expanded", "false");
    }
    activeTermAnchor = null;
    activeTermPinned = false;
  }

  function showTermPopover(anchorEl, key, pinned) {
    const pop = getTermPopoverEl();
    if (!pop || !anchorEl) return;
    if (termHoverHideTimer) {
      clearTimeout(termHoverHideTimer);
      termHoverHideTimer = null;
    }
    if (activeTermAnchor && activeTermAnchor !== anchorEl) {
      activeTermAnchor.setAttribute("aria-expanded", "false");
    }
    const g = GLOSSARY_MAP.get(key) || { term: key, direction: "", short: "Glossary term", why: "" };
    activeTermAnchor = anchorEl;
    activeTermPinned = Boolean(pinned);
    anchorEl.setAttribute("aria-expanded", "true");

    pop.innerHTML = `
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <div class="font-semibold text-[var(--foreground)]">${esc(g.term)}</div>
          ${g.direction ? `<div class="text-[var(--primary)] font-medium mt-0.5">${esc(g.direction)}</div>` : ""}
        </div>
        <button type="button" id="term-popover-close" aria-label="Close explanation" class="text-xs px-1.5 py-0.5 rounded-md bg-[var(--secondary)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] border border-[var(--card-border)] shrink-0">✕</button>
      </div>
      <p class="text-[var(--foreground)] leading-relaxed m-0">${esc(g.short)}</p>
      ${g.why ? `<p class="text-[var(--muted-foreground)] leading-relaxed m-0">${esc(g.why)}</p>` : ""}
      <div class="pt-1.5 border-t border-[var(--card-border)] flex items-center justify-between gap-2">
        <button type="button" id="term-popover-glossary" class="text-xs font-medium text-[var(--primary)] hover:underline cursor-pointer bg-transparent border-0 p-0">Open in full glossary →</button>
      </div>
    `;
    pop.classList.remove("hidden");

    const anchorRect = anchorEl.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - popRect.width - 8);
    const left = Math.min(Math.max(8, anchorRect.left), maxLeft);
    let top = anchorRect.bottom + 8;
    if (top + popRect.height > window.innerHeight - 8) {
      top = Math.max(8, anchorRect.top - popRect.height - 8);
    }
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;

    const closeBtn = document.getElementById("term-popover-close");
    if (closeBtn) {
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        hideTermPopover();
      });
    }
    const glosBtn = document.getElementById("term-popover-glossary");
    if (glosBtn) {
      glosBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        hideTermPopover();
        openGlossary(key);
      });
    }
  }

  function attachTooltips(container) {
    for (const el of container.querySelectorAll("[data-tip]")) {
      el.addEventListener("mouseenter", (e) => showTooltip(e, el.getAttribute("data-tip"), el));
      el.addEventListener("mousemove", (e) => showTooltip(e, el.getAttribute("data-tip"), el));
      el.addEventListener("mouseleave", hideTooltip);
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        showTooltip(e, el.getAttribute("data-tip"), el);
      });
    }
  }

  function attachTermChips(container) {
    for (const el of container.querySelectorAll(".term-chip[data-term]")) {
      const key = el.getAttribute("data-term");
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        if (activeTermAnchor === el && activeTermPinned) {
          hideTermPopover();
        } else {
          showTermPopover(el, key, true);
        }
      });
      el.addEventListener("pointerenter", (e) => {
        if (e.pointerType !== "mouse") return;
        if (termHoverHideTimer) {
          clearTimeout(termHoverHideTimer);
          termHoverHideTimer = null;
        }
        if (!activeTermPinned) showTermPopover(el, key, false);
      });
      el.addEventListener("pointerleave", (e) => {
        if (e.pointerType !== "mouse" || activeTermPinned) return;
        termHoverHideTimer = setTimeout(hideTermPopover, 160);
      });
    }
  }

  // ---------------------------------------------------------------------------
  // SVG Chart Primitives & Label Collision Helper (All SVG <text> >= 12px)
  // ---------------------------------------------------------------------------
  function niceDomain(values, includeZero) {
    const clean = values.filter(isNum);
    if (!clean.length) return [0, 1];
    let mn = Math.min(...clean);
    let mx = Math.max(...clean);
    if (includeZero) mn = Math.min(0, mn);
    if (mn === mx) {
      const pad = mn === 0 ? 1 : Math.abs(mn) * 0.15;
      return [includeZero ? 0 : mn - pad, mx + pad];
    }
    const span = mx - mn;
    const lo = includeZero ? 0 : Math.max(0, mn - span * 0.10);
    const hi = mx + span * 0.14;
    return [lo, hi];
  }

  function niceTicks(lo, hi, count) {
    const n = count || 5;
    const span = hi - lo;
    if (span <= 0) return [lo];
    const rough = span / (n - 1);
    const pow = Math.pow(10, Math.floor(Math.log10(rough)));
    const mult = rough / pow;
    const step = (mult <= 1.5 ? 1 : mult <= 3 ? 2 : mult <= 7 ? 5 : 10) * pow;
    const start = Math.ceil(lo / step) * step;
    const ticks = [];
    for (let v = start; v <= hi + step * 1e-9; v += step) {
      ticks.push(Number(v.toPrecision(10)));
    }
    return ticks.length ? ticks : [lo, hi];
  }

  function fmtTick(v, span) {
    if (Math.abs(v) >= 1000) return Math.round(v).toString();
    if (span >= 20) return Math.round(v).toString();
    if (span >= 3) return v.toFixed(1).replace(/\.0$/, "");
    return v.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  }

  function placeLabels(items, minTop, maxBottom) {
    const placed = [];
    const sorted = items.slice().sort((a, b) => a.ly - b.ly);
    for (const item of sorted) {
      let ly = Math.max(minTop, Math.min(maxBottom, item.ly));
      for (let attempt = 0; attempt < 6; attempt++) {
        const clash = placed.find((p) => Math.abs(p.lx - item.lx) < 84 && Math.abs(p.ly - ly) < 16);
        if (!clash) break;
        const altDown = ly + 16;
        const altUp = ly - 16;
        if (altDown <= maxBottom) ly = altDown;
        else if (altUp >= minTop) ly = altUp;
      }
      placed.push(Object.assign({}, item, { ly }));
    }
    return placed;
  }

  function renderFleetOverviewSvg(fleet) {
    const rows = fleet.map((v) => {
      const stBest = v.stAnalysis ? v.stAnalysis.sweet.eNorm : null;
      const mtBest = v.mtAnalysis ? v.mtAnalysis.sweet.eNorm : null;
      const idleW = v.gpuAnalysis && isNum(v.gpuAnalysis.idleLowTotW)
        ? Math.min(v.gpuAnalysis.idleLowTotW, v.gpuAnalysis.idleAutoTotW ?? Infinity)
        : (v.idleSummary ? v.idleSummary.w : null);
      return { host: v.hostname, isSoc: v.isSoc, stBest, mtBest, idleW, stLabel: v.stAnalysis ? v.stAnalysis.sweet.g.label : "n/a" };
    });
    if (!rows.length) return "";

    const W = 760;
    const rowH = 54;
    const midGap = 36;
    const M = { top: 46, right: 24, bottom: 20, left: 112 };
    const H = M.top + M.bottom + rows.length * rowH;
    const colW = (W - M.left - M.right - midGap) / 2;
    const ix0 = M.left + colW + midGap;
    const maxNorm = Math.max(1, ...rows.flatMap((r) => [r.stBest || 0, r.mtBest || 0]));
    const maxIdle = Math.max(1, ...rows.map((r) => r.idleW || 0));

    let svg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart" role="img" aria-label="Fleet Cross-System Comparison">`;
    svg += `<text x="${M.left}" y="15" fill="var(--foreground)" font-size="12" font-weight="600">Normalized Best Compute Energy</text>`;
    svg += `<text x="${M.left}" y="31" fill="var(--muted-foreground)" font-size="12">J / 100k units · lower is better</text>`;
    svg += `<text x="${ix0}" y="15" fill="var(--foreground)" font-size="12" font-weight="600">Lowest Idle System Power</text>`;
    svg += `<text x="${ix0}" y="31" fill="var(--muted-foreground)" font-size="12">W · lower is better</text>`;
    svg += `<line x1="${(M.left + colW + midGap / 2).toFixed(1)}" y1="6" x2="${(M.left + colW + midGap / 2).toFixed(1)}" y2="${H - M.bottom}" stroke="var(--border)" stroke-width="1" opacity="0.6" />`;

    rows.forEach((r, i) => {
      const y = M.top + i * rowH;
      svg += `<text x="${M.left - 10}" y="${y + 20}" text-anchor="end" fill="var(--foreground)" font-size="12" font-weight="600">${esc(r.host)}</text>`;
      svg += `<text x="${M.left - 10}" y="${y + 36}" text-anchor="end" fill="var(--muted-foreground)" font-size="12">${r.isSoc ? "APU SoC" : "dGPU"}</text>`;

      if (isNum(r.stBest)) {
        const wSt = (r.stBest / maxNorm) * (colW - 100);
        const tipSt = `<div class='font-semibold'>${esc(r.host)} Best ST</div><div>Normalized Energy: <b>${fmt(r.stBest, 1)} J/100k</b> @ ${esc(r.stLabel)}</div>`;
        svg += `<rect x="${M.left}" y="${y + 6}" width="${Math.max(4, wSt).toFixed(1)}" height="14" rx="3" fill="var(--chart-1)" opacity="0.9" data-tip="${esc(tipSt)}" />`;
        svg += `<text x="${(M.left + wSt + 6).toFixed(1)}" y="${y + 18}" fill="var(--foreground)" font-size="12">ST ${fmt(r.stBest, 1)} J</text>`;
      }
      if (isNum(r.mtBest)) {
        const wMt = (r.mtBest / maxNorm) * (colW - 100);
        const tipMt = `<div class='font-semibold'>${esc(r.host)} Best MT</div><div>Normalized Energy: <b>${fmt(r.mtBest, 1)} J/100k</b></div>`;
        svg += `<rect x="${M.left}" y="${y + 24}" width="${Math.max(4, wMt).toFixed(1)}" height="14" rx="3" fill="var(--chart-2)" opacity="0.9" data-tip="${esc(tipMt)}" />`;
        svg += `<text x="${(M.left + wMt + 6).toFixed(1)}" y="${y + 36}" fill="var(--foreground)" font-size="12">MT ${fmt(r.mtBest, 1)} J</text>`;
      }

      if (isNum(r.idleW)) {
        const wId = (r.idleW / maxIdle) * (colW - 88);
        const tipId = `<div class='font-semibold'>${esc(r.host)} Lowest Idle</div><div>Power: <b>${fmt(r.idleW, 2)} W</b> (${r.isSoc ? "SoC RAPL" : "Total CPU+GPU"})</div>`;
        svg += `<rect x="${ix0}" y="${y + 13}" width="${Math.max(4, wId).toFixed(1)}" height="20" rx="4" fill="var(--chart-3)" opacity="0.9" data-tip="${esc(tipId)}" />`;
        svg += `<text x="${(ix0 + wId + 6).toFixed(1)}" y="${y + 28}" fill="var(--foreground)" font-size="12">${fmt(r.idleW, 2)} W</text>`;
      }
    });

    svg += "</svg>";
    return svg;
  }

  function renderParetoChartBundle(dsList, workload, basis, normalized, showReps) {
    if (workload === "idle") {
      return {
        svg: renderIdlePowerBarsSvg(dsList, basis),
        legendHtml: `<div class="text-xs text-[var(--muted-foreground)]">Bars compare median idle watts (whiskers show min–max spread across repetitions).</div>`,
        narrative: "Idle charts highlight baseline platform power before any task runs; look for the lowest bars on both RAPL CPU and Total power."
      };
    }

    const W = 720, H = 380;
    const M = { top: 28, right: 28, bottom: 50, left: 68 };
    const pw = W - M.left - M.right;
    const ph = H - M.top - M.bottom;

    const seriesPoints = [];
    const allX = [], allY = [];

    dsList.forEach((ds, dIdx) => {
      const groups = groupPoints(ds, workload);
      const dsTag = `${ds.meta.hostname} ${shortTime(ds.meta.timestamp)}`;
      groups.forEach((g, gIdx) => {
        const xs = [], ys = [], pairs = [];
        for (const r of g.runs) {
          const rawX = getPerfX(r);
          const rawY = getEnergyRaw(r, basis);
          if (!isNum(rawX) || !isNum(rawY)) continue;
          const nx = rawX * normFactorTime(ds, r, normalized);
          const ny = rawY * normFactorEnergy(ds, r, normalized);
          xs.push(nx);
          ys.push(ny);
          pairs.push({ x: nx, y: ny, r });
          allX.push(nx);
          allY.push(ny);
        }
        const mx = median(xs), my = median(ys);
        if (isNum(mx) && isNum(my)) {
          const seriesId = dsList.length > 1 ? ds.uid : g.key;
          const color = dsList.length > 1
            ? CHART_COLORS[dIdx % CHART_COLORS.length]
            : CHART_COLORS[gIdx % CHART_COLORS.length];
          seriesPoints.push({
            ds,
            dsTag,
            seriesId,
            group: g,
            x: mx,
            y: my,
            edp: mx * my,
            xStats: stats(xs),
            yStats: stats(ys),
            pairs,
            color,
            label: dsList.length > 1 ? `${ds.meta.hostname} · ${g.label}` : g.label
          });
        }
      });
    });

    if (!seriesPoints.length) {
      return {
        svg: `<div class="text-xs text-[var(--muted-foreground)] py-10 text-center">No valid ${esc(basis)} / performance data for ${esc(workload)}.</div>`,
        legendHtml: "",
        narrative: `No ${workload.toUpperCase()} runs recorded in the active selection.`
      };
    }

    const [xLo, xHi] = niceDomain(allX, false);
    const [yLo, yHi] = niceDomain(allY, false);
    const sx = (x) => M.left + ((x - xLo) / (xHi - xLo)) * pw;
    const sy = (y) => M.top + ph - ((y - yLo) / (yHi - yLo)) * ph;

    const sorted = seriesPoints.slice().sort((a, b) => a.x - b.x || a.y - b.y);
    const pareto = [];
    let bestY = Infinity;
    for (const pt of sorted) {
      if (pt.y < bestY - 1e-9) {
        pareto.push(pt);
        bestY = pt.y;
      }
    }
    const paretoSet = new Set(pareto);
    const minEdpPt = seriesPoints.slice().sort((a, b) => a.edp - b.edp)[0];
    const minEnergyPt = seriesPoints.slice().sort((a, b) => a.y - b.y)[0];

    let svg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart" role="img" aria-label="Pareto Frontier Chart">`;
    // Directional optimality hint inside bottom-left quadrant
    svg += `<text x="${M.left + 8}" y="${M.top + 16}" fill="var(--success)" font-size="12" font-weight="600">Optimal zone: bottom-left (faster &amp; less energy)</text>`;

    for (const t of niceTicks(xLo, xHi, 6)) {
      const x = sx(t);
      svg += `<line x1="${x.toFixed(1)}" y1="${M.top}" x2="${x.toFixed(1)}" y2="${M.top + ph}" stroke="var(--card-border)" stroke-width="1" />`;
      svg += `<text x="${x.toFixed(1)}" y="${H - 26}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12">${fmtTick(t, xHi - xLo)}</text>`;
    }
    for (const t of niceTicks(yLo, yHi, 5)) {
      const y = sy(t);
      svg += `<line x1="${M.left}" y1="${y.toFixed(1)}" x2="${M.left + pw}" y2="${y.toFixed(1)}" stroke="var(--card-border)" stroke-width="1" />`;
      svg += `<text x="${M.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--muted-foreground)" font-size="12">${fmtTick(t, yHi - yLo)}</text>`;
    }

    const edps = seriesPoints.map((p) => p.edp).sort((a, b) => a - b);
    const isoVals = Array.from(new Set([
      edps[0],
      edps[Math.floor(edps.length / 2)],
      edps[edps.length - 1]
    ])).filter(isNum);
    for (const k of isoVals) {
      const pts = [];
      for (let i = 0; i <= 36; i++) {
        const xv = xLo + (i / 36) * (xHi - xLo);
        if (xv <= 0) continue;
        const yv = k / xv;
        if (yv >= yLo && yv <= yHi) pts.push(`${sx(xv).toFixed(1)},${sy(yv).toFixed(1)}`);
      }
      if (pts.length >= 2) {
        svg += `<polyline fill="none" stroke="var(--border)" stroke-width="1" stroke-dasharray="3,4" opacity="0.6" points="${pts.join(" ")}" />`;
      }
    }

    svg += `<line x1="${M.left}" y1="${M.top + ph}" x2="${M.left + pw}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1.5" />`;
    svg += `<line x1="${M.left}" y1="${M.top}" x2="${M.left}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1.5" />`;

    const xUnit = workload === "burst"
      ? (normalized ? "Normalized p95 Latency (ms / 200u · left is faster)" : "p95 Chunk Latency (ms · left is faster)")
      : (normalized ? "Normalized Duration (s / 100k units · left is faster)" : "Completion Time (s · left is faster)");
    const yUnit = normalized
      ? (workload === "burst" ? `${basisLabel(dsList[0], basis)} Energy (J / 10k units)` : `${basisLabel(dsList[0], basis)} Energy (J / 100k units)`)
      : `${basisLabel(dsList[0], basis)} Energy (J)`;

    svg += `<text x="${M.left + pw / 2}" y="${H - 6}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12">${esc(xUnit)}</text>`;
    svg += `<text x="16" y="${M.top + ph / 2}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12" transform="rotate(-90 16 ${M.top + ph / 2})">${esc(yUnit)}</text>`;

    if (pareto.length >= 2) {
      const pathPts = pareto.map((p) => `${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(" ");
      svg += `<polyline fill="none" stroke="var(--success)" stroke-width="2" stroke-dasharray="6,4" points="${pathPts}" />`;
    }

    if (showReps) {
      for (const pt of seriesPoints) {
        const muted = state.highlightSeries && state.highlightSeries !== pt.seriesId;
        const op = muted ? "0.1" : "0.35";
        for (const pair of pt.pairs) {
          const cx = sx(pair.x), cy = sy(pair.y);
          const tip = `<div class='font-semibold'>${esc(pt.label)} (Rep ${pair.r.rep + 1})</div>` +
            `<div>Energy: <b>${fmt(pair.y, 1)} J</b> | Perf: <b>${fmt(pair.x, 2)}</b></div>` +
            `<div>Peak: ${fmt(pair.r.fpeak, 0)} MHz | Tmax: ${fmt(pair.r.tmax, 1)} °C</div>`;
          svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4" fill="${pt.color}" opacity="${op}" data-tip="${esc(tip)}" />`;
        }
      }
    }

    const labelCandidates = [];
    for (const pt of seriesPoints) {
      const cx = sx(pt.x), cy = sy(pt.y);
      const isPareto = paretoSet.has(pt);
      const isSweet = pt === minEdpPt;
      const muted = state.highlightSeries && state.highlightSeries !== pt.seriesId;
      const ptOp = muted ? "0.25" : "1";

      if (isPareto) {
        svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="10" fill="none" stroke="var(--success)" stroke-width="2" opacity="${ptOp}" />`;
      }
      if (isSweet) {
        svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="14" fill="none" stroke="var(--primary)" stroke-width="1.5" stroke-dasharray="3,2" opacity="${ptOp}" />`;
      }
      const g = pt.group;
      const tip = `<div class='font-semibold'>${esc(pt.label)}${isSweet ? " ★ Min-EDP Sweet Spot" : (isPareto ? " (Pareto-optimal)" : "")}</div>` +
        `<div>Energy: <b>${fmt(pt.y, 1)}</b> [${fmt(pt.yStats.min, 1)}–${fmt(pt.yStats.max, 1)}]</div>` +
        `<div>${workload === "burst" ? "p95" : "Time"}: <b>${fmt(pt.x, 2)}</b> [${fmt(pt.xStats.min, 2)}–${fmt(pt.xStats.max, 2)}]</div>` +
        `<div>EDP: <b>${fmt(pt.edp, 0)}</b></div>` +
        `<div>Cap: ${g.cap_mhz || "?"} MHz | Boost: ${g.boost == null ? "?" : (g.boost ? "ON" : "OFF")} | EPP: ${esc(g.epp || "?")} | GPU: ${esc(g.gpu_dpm || "?")}</div>`;

      svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="6" fill="${pt.color}" stroke="var(--card)" stroke-width="1.5" opacity="${ptOp}" />`;
      const anchor = cx > M.left + pw * 0.72 ? "end" : "start";
      const dx = anchor === "end" ? -12 : 12;
      labelCandidates.push({
        lx: cx + dx,
        ly: cy - 8,
        anchor,
        label: isSweet ? `${pt.label} ★` : pt.label,
        opacity: ptOp
      });
      svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="14" fill="transparent" class="cursor-pointer" data-tip="${esc(tip)}" />`;
    }

    for (const lbl of placeLabels(labelCandidates, M.top + 28, M.top + ph - 6)) {
      svg += `<text x="${lbl.lx.toFixed(1)}" y="${lbl.ly.toFixed(1)}" text-anchor="${lbl.anchor}" fill="var(--foreground)" opacity="${lbl.opacity}" font-size="12" font-weight="600">${esc(lbl.label)}</text>`;
    }

    svg += "</svg>";

    const uniqueLegend = [];
    const seenLegend = new Set();
    for (const pt of seriesPoints) {
      if (seenLegend.has(pt.seriesId)) continue;
      seenLegend.add(pt.seriesId);
      uniqueLegend.push({
        id: pt.seriesId,
        label: dsList.length > 1 ? pt.dsTag : pt.group.label,
        color: pt.color
      });
    }

    const legendHtml = `
      <div class="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--card-border)] text-xs">
        <span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[var(--secondary)] text-[var(--muted-foreground)]">
          <span class="inline-block w-3 h-3 rounded-full border-2 border-[var(--success)]"></span>
          <span>Green halo = Pareto-optimal</span>
        </span>
        <span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[var(--secondary)] text-[var(--muted-foreground)]">
          <span class="inline-block w-3 h-3 rounded-full border border-dashed border-[var(--primary)]"></span>
          <span>Dashed ring (★) = Sweet Spot (Min EDP)</span>
        </span>
        ${uniqueLegend.map((it) => {
          const active = state.highlightSeries === it.id;
          return `<button type="button" data-legend-series="${esc(it.id)}" class="legend-filter-btn inline-flex items-center gap-1.5 px-2 py-0.5 rounded border transition ${active ? "bg-[var(--accent)] border-[var(--primary)] text-[var(--foreground)] font-semibold" : "bg-[var(--secondary)] border-[var(--card-border)] text-[var(--muted-foreground)]"}">
            <span class="inline-block w-2.5 h-2.5 rounded-full" style="background:${it.color}"></span>
            <span>${esc(it.label)}</span>
          </button>`;
        }).join("")}
      </div>
    `;

    const narrative = minEdpPt
      ? `<b>Reading this chart:</b> <b>${esc(minEdpPt.label)}</b> achieves the best overall Energy-Delay balance (<b>${fmt(minEdpPt.y, 1)} J</b> in <b>${fmt(minEdpPt.x, 2)}${workload === "burst" ? " ms" : " s"}</b>)` +
        (minEnergyPt && minEnergyPt !== minEdpPt
          ? `, while <b>${esc(minEnergyPt.label)}</b> saves slightly more raw energy (<b>${fmt(minEnergyPt.y, 1)} J</b>) at slower speed.`
          : `, matching the lowest raw energy too.`) +
        ` Dashed curves trace constant EDP bands; points inside the bottom-left green frontier outperform everything above/right of them.`
      : "";

    return { svg, legendHtml, narrative };
  }

  function renderParetoSvg(dsList, workload, basis, normalized, showReps) {
    return renderParetoChartBundle(dsList, workload, basis, normalized, showReps).svg;
  }

  function renderIdlePowerBarsSvg(dsList, basis) {
    const W = 720, H = 360;
    const M = { top: 26, right: 24, bottom: 58, left: 60 };
    const pw = W - M.left - M.right;
    const ph = H - M.top - M.bottom;

    const bars = [];
    dsList.forEach((ds) => {
      for (const g of groupPoints(ds, "idle")) {
        const rapl = stats(g.runs.map((r) => r.rapl_w));
        const gpu = stats(g.runs.map((r) => r.gpu_w));
        const tot = stats(g.runs.map((r) => getPowerRaw(r, basis)));
        const label = dsList.length > 1 ? `${ds.meta.hostname.slice(0, 8)} ${g.label}` : g.label;
        bars.push({ ds, g, rapl, gpu, tot, label });
      }
    });

    if (!bars.length) return `<div class="text-xs text-[var(--muted-foreground)] py-8 text-center">No idle measurements available.</div>`;

    const allVals = [];
    bars.forEach((b) => {
      if (b.rapl) allVals.push(b.rapl.max);
      if (b.gpu) allVals.push(b.gpu.max);
      if (b.tot) allVals.push(b.tot.max);
    });
    const [yLo, yHi] = niceDomain(allVals, true);
    const sy = (y) => M.top + ph - ((y - yLo) / (yHi - yLo)) * ph;

    let svg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart" role="img" aria-label="Idle Power Breakdown">`;
    for (const t of niceTicks(yLo, yHi, 5)) {
      const y = sy(t);
      svg += `<line x1="${M.left}" y1="${y.toFixed(1)}" x2="${M.left + pw}" y2="${y.toFixed(1)}" stroke="var(--card-border)" stroke-width="1" />`;
      svg += `<text x="${M.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--muted-foreground)" font-size="12">${fmtTick(t, yHi - yLo)}</text>`;
    }
    svg += `<line x1="${M.left}" y1="${M.top + ph}" x2="${M.left + pw}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1.5" />`;
    svg += `<text x="16" y="${M.top + ph / 2}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12" transform="rotate(-90 16 ${M.top + ph / 2})">Power (W · lower is better)</text>`;

    const groupW = pw / bars.length;
    const subNames = [
      { key: "rapl", label: "RAPL CPU", color: "var(--chart-1)" },
      { key: "gpu", label: "AMDGPU PPT", color: "var(--chart-3)" },
      { key: "tot", label: basisLabel(dsList[0], basis), color: "var(--chart-2)" }
    ];

    bars.forEach((b, i) => {
      const gx = M.left + i * groupW;
      const bw = Math.min(28, (groupW - 14) / 3);
      const startX = gx + (groupW - bw * 3 - 6) / 2;
      subNames.forEach((sub, j) => {
        const st = b[sub.key];
        if (!st) return;
        const bx = startX + j * (bw + 3);
        const by = sy(st.median);
        const bh = Math.max(2, (M.top + ph) - by);
        const tip = `<div class='font-semibold'>${esc(b.label)} — ${esc(sub.label)}</div>` +
          `<div>Median: <b>${fmt(st.median, 2)} W</b> [${fmt(st.min, 2)}–${fmt(st.max, 2)} W]</div>`;
        svg += `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="3" fill="${sub.color}" opacity="0.88" data-tip="${esc(tip)}" />`;
        const ymin = sy(st.max), ymax = sy(st.min);
        const cx = bx + bw / 2;
        svg += `<line x1="${cx.toFixed(1)}" y1="${ymin.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${ymax.toFixed(1)}" stroke="var(--foreground)" stroke-width="1.5" pointer-events="none" />`;
        if (bars.length <= 4) {
          svg += `<text x="${cx.toFixed(1)}" y="${Math.max(M.top + 12, ymin - 4).toFixed(1)}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12">${fmt(st.median, 1)}</text>`;
        }
      });
      svg += `<text x="${(gx + groupW / 2).toFixed(1)}" y="${H - 30}" text-anchor="middle" fill="var(--foreground)" font-size="12" font-weight="600">${esc(b.label)}</text>`;
    });

    subNames.forEach((sub, idx) => {
      const lx = M.left + idx * 155;
      svg += `<rect x="${lx}" y="${H - 14}" width="10" height="10" rx="2" fill="${sub.color}" />`;
      svg += `<text x="${lx + 14}" y="${H - 4}" fill="var(--muted-foreground)" font-size="12">${esc(sub.label)}</text>`;
    });

    svg += "</svg>";
    return svg;
  }

  function renderCapCurveBundle(ds, workload, basis, yMetric, normalized, showReps) {
    const W = 720, H = 375;
    const M = { top: 28, right: 28, bottom: 60, left: 68 };
    const pw = W - M.left - M.right;
    const ph = H - M.top - M.bottom;

    const groups = groupPoints(ds, workload).filter((g) => isNum(g.cap_mhz));
    if (!groups.length) {
      return {
        svg: `<div class="text-xs text-[var(--muted-foreground)] py-10 text-center">No CPU frequency cap metadata found in this run.</div>`,
        legendHtml: "",
        narrative: ""
      };
    }

    function extractY(r) {
      if (yMetric === "energy") {
        const e = getEnergyRaw(r, basis);
        return isNum(e) ? e * normFactorEnergy(ds, r, normalized) : null;
      }
      if (yMetric === "efficiency") {
        const e = getEnergyRaw(r, basis);
        const u = totalWorkUnitsForRun(ds, r);
        return (isNum(e) && e > 0 && u) ? (u / e) : null;
      }
      if (yMetric === "perf") {
        const p = getPerfX(r);
        return isNum(p) ? p * normFactorTime(ds, r, normalized) : null;
      }
      if (yMetric === "temp") return isNum(r.tmax) ? r.tmax : null;
      if (yMetric === "power") return getPowerRaw(r, basis);
      return null;
    }

    const isSweep = ds.meta.mode === "sweep";
    const seriesMap = new Map();
    const allX = [], allY = [];

    for (const g of groups) {
      const vals = [];
      const pts = [];
      for (const r of g.runs) {
        const y = extractY(r);
        if (isNum(y)) {
          vals.push(y);
          pts.push({ x: g.cap_mhz, y, r });
          allY.push(y);
        }
      }
      const my = median(vals);
      if (!isNum(my)) continue;
      allX.push(g.cap_mhz);
      const sKey = isSweep ? `EPP=${g.epp || "?"} | GPU=${g.gpu_dpm || "?"}` : "Operating Points";
      if (!seriesMap.has(sKey)) seriesMap.set(sKey, []);
      seriesMap.get(sKey).push({
        group: g,
        x: g.cap_mhz,
        y: my,
        yStats: stats(vals),
        pts
      });
    }

    if (!allY.length) {
      return {
        svg: `<div class="text-xs text-[var(--muted-foreground)] py-10 text-center">Metric '${esc(yMetric)}' is unavailable for workload '${esc(workload)}'.</div>`,
        legendHtml: "",
        narrative: ""
      };
    }

    const higherIsBetter = yMetric === "efficiency";
    const flatItems = Array.from(seriesMap.values()).flat();
    const bestItem = flatItems.slice().sort((a, b) => higherIsBetter ? (b.y - a.y) : (a.y - b.y))[0];
    const [xLo, xHi] = niceDomain(allX, false);
    const [yLo, yHi] = niceDomain(allY, yMetric === "efficiency" || yMetric === "power");
    const sx = (x) => M.left + ((x - xLo) / (xHi - xLo)) * pw;
    const sy = (y) => M.top + ph - ((y - yLo) / (yHi - yLo)) * ph;

    let svg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart" role="img" aria-label="Frequency Cap Response Curve">`;
    svg += `<text x="${M.left + 8}" y="${M.top + 16}" fill="var(--success)" font-size="12" font-weight="600">${higherIsBetter ? "Higher is better" : "Lower is better"} · Best: ${bestItem ? `${esc(bestItem.group.label)} (${fmt(bestItem.y, 1)})` : "n/a"}</text>`;

    for (const t of niceTicks(xLo, xHi, 6)) {
      const x = sx(t);
      svg += `<line x1="${x.toFixed(1)}" y1="${M.top}" x2="${x.toFixed(1)}" y2="${M.top + ph}" stroke="var(--card-border)" stroke-width="1" />`;
      svg += `<text x="${x.toFixed(1)}" y="${M.top + ph + 16}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12">${Math.round(t)}</text>`;
    }
    for (const t of niceTicks(yLo, yHi, 5)) {
      const y = sy(t);
      svg += `<line x1="${M.left}" y1="${y.toFixed(1)}" x2="${M.left + pw}" y2="${y.toFixed(1)}" stroke="var(--card-border)" stroke-width="1" />`;
      svg += `<text x="${M.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--muted-foreground)" font-size="12">${fmtTick(t, yHi - yLo)}</text>`;
    }

    if (bestItem) {
      const bx = sx(bestItem.x);
      svg += `<line x1="${bx.toFixed(1)}" y1="${M.top + 22}" x2="${bx.toFixed(1)}" y2="${M.top + ph}" stroke="var(--success)" stroke-width="1.5" stroke-dasharray="4,3" opacity="0.8" />`;
    }

    svg += `<line x1="${M.left}" y1="${M.top + ph}" x2="${M.left + pw}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1.5" />`;
    svg += `<line x1="${M.left}" y1="${M.top}" x2="${M.left}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1.5" />`;

    const yLabels = {
      energy: normalized ? `${basisLabel(ds, basis)} Energy (normalized J)` : `${basisLabel(ds, basis)} Energy (J)`,
      efficiency: "Work Efficiency (units / J · higher is better)",
      perf: workload === "burst" ? "p95 Latency (ms)" : "Completion Time (s)",
      temp: "Peak Tctl Temperature (°C)",
      power: `${basisLabel(ds, basis)} Average Power (W)`
    };
    svg += `<text x="${M.left + pw / 2}" y="${M.top + ph + 36}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12">CPU scaling_max_freq Cap (MHz)</text>`;
    svg += `<text x="16" y="${M.top + ph / 2}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12" transform="rotate(-90 16 ${M.top + ph / 2})">${esc(yLabels[yMetric] || yMetric)}</text>`;

    let sIdx = 0;
    const labelCandidates = [];
    const legendItems = [];

    for (const [sKey, list] of seriesMap.entries()) {
      const color = CHART_COLORS[sIdx % CHART_COLORS.length];
      legendItems.push({ label: sKey, color });
      list.sort((a, b) => a.x - b.x);
      if (list.length >= 2) {
        const poly = list.map((p) => `${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(" ");
        svg += `<polyline fill="none" stroke="${color}" stroke-width="2.5" points="${poly}" />`;
      }

      for (const item of list) {
        if (showReps) {
          for (const p of item.pts) {
            svg += `<circle cx="${sx(p.x).toFixed(1)}" cy="${sy(p.y).toFixed(1)}" r="3.5" fill="${color}" opacity="0.35" />`;
          }
        }
        const cx = sx(item.x), cy = sy(item.y);
        const g = item.group;
        const isBest = item === bestItem;
        if (isBest) {
          svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="10" fill="none" stroke="var(--success)" stroke-width="2" />`;
        }
        const tip = `<div class='font-semibold'>${esc(g.label)} (${item.x} MHz)${isBest ? " ★ Optimal" : ""}</div>` +
          `<div>Series: ${esc(sKey)}</div>` +
          `<div>Median: <b>${fmt(item.y, 2)}</b> [${fmt(item.yStats.min, 2)}–${fmt(item.yStats.max, 2)}]</div>` +
          `<div>Boost: ${g.boost == null ? "?" : (g.boost ? "ON" : "OFF")} | EPP: ${esc(g.epp || "?")} | GPU DPM: ${esc(g.gpu_dpm || "?")}</div>`;
        svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="5.5" fill="${color}" stroke="var(--card)" stroke-width="1.5" />`;
        const anchor = cx > M.left + pw * 0.78 ? "end" : "start";
        const dx = anchor === "end" ? -10 : 10;
        labelCandidates.push({ lx: cx + dx, ly: cy - 8, anchor, label: g.label });
        svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="13" fill="transparent" class="cursor-pointer" data-tip="${esc(tip)}" />`;
      }
      sIdx++;
    }

    for (const lbl of placeLabels(labelCandidates, M.top + 26, M.top + ph - 6)) {
      svg += `<text x="${lbl.lx.toFixed(1)}" y="${lbl.ly.toFixed(1)}" text-anchor="${lbl.anchor}" fill="var(--foreground)" font-size="12">${esc(lbl.label)}</text>`;
    }

    svg += "</svg>";

    const legendHtml = `
      <div class="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--card-border)] text-xs">
        <span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[var(--secondary)] text-[var(--muted-foreground)]">
          <span class="inline-block w-3 h-3 rounded-full border-2 border-[var(--success)]"></span>
          <span>Dashed line &amp; ring = Optimal cap for selected metric</span>
        </span>
        ${legendItems.map((it) => `
          <span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[var(--secondary)] text-[var(--muted-foreground)]">
            <span class="inline-block w-2.5 h-2.5 rounded-full" style="background:${it.color}"></span>
            <span>${esc(it.label)}</span>
          </span>
        `).join("")}
      </div>
    `;

    let narrative = "";
    if (bestItem && flatItems.length >= 2) {
      const sortedX = flatItems.slice().sort((a, b) => a.x - b.x);
      const lowCap = sortedX[0];
      if (yMetric === "energy" && lowCap.x < bestItem.x && lowCap.y > bestItem.y * 1.1) {
        const penaltyPct = ((lowCap.y - bestItem.y) / bestItem.y) * 100;
        narrative = `<b>Race-to-Idle valley visible:</b> Capping down to <b>${esc(lowCap.group.label)}</b> (${lowCap.x} MHz) costs <b>+${penaltyPct.toFixed(1)}%</b> more energy than the minimum at <b>${esc(bestItem.group.label)}</b> (${bestItem.x} MHz).`;
      } else {
        narrative = `<b>Reading this curve:</b> Best <b>${esc(yMetric)}</b> occurs at <b>${esc(bestItem.group.label)}</b> (${bestItem.x} MHz, value <b>${fmt(bestItem.y, 2)}</b>).`;
      }
    }

    return { svg, legendHtml, narrative };
  }

  function renderCapCurveSvg(ds, workload, basis, yMetric, normalized, showReps) {
    return renderCapCurveBundle(ds, workload, basis, yMetric, normalized, showReps).svg;
  }

  function renderEdpThermalSvg(ds, workload, basis) {
    const groups = groupPoints(ds, workload);
    const rows = [];
    groups.forEach((g, idx) => {
      const eVals = [], tVals = [], tmaxVals = [], fVals = [];
      for (const r of g.runs) {
        const e = getEnergyRaw(r, basis);
        const t = getPerfX(r);
        if (isNum(e)) eVals.push(e);
        if (isNum(t)) tVals.push(t);
        if (isNum(r.tmax)) tmaxVals.push(r.tmax);
        const f = workload === "mt" ? r.fmean : r.fpeak;
        if (isNum(f)) fVals.push(f);
      }
      const me = median(eVals), mt = median(tVals);
      const edp = (isNum(me) && isNum(mt)) ? me * mt : null;
      if (isNum(edp) || tmaxVals.length) {
        rows.push({
          label: g.label,
          edp,
          tmax: median(tmaxVals),
          freq: median(fVals),
          color: CHART_COLORS[idx % CHART_COLORS.length]
        });
      }
    });

    if (!rows.length) return `<div class="text-xs text-[var(--muted-foreground)] py-8 text-center">EDP &amp; thermal data unavailable for ${esc(workload)}.</div>`;

    const minEdp = Math.min(...rows.map((r) => r.edp ?? Infinity));
    const W = 760, rowH = 38;
    const M = { top: 32, right: 24, bottom: 24, left: 124 };
    const H = M.top + M.bottom + rows.length * rowH;
    const midGap = 32;
    const colW = (W - M.left - M.right - midGap) / 2;

    const maxEdp = Math.max(1, ...rows.map((r) => r.edp || 0));
    const maxTemp = Math.max(95, ...rows.map((r) => r.tmax || 0)) * 1.05;

    let svg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart" role="img" aria-label="EDP and Temperature Comparison">`;
    svg += `<text x="${M.left}" y="18" fill="var(--muted-foreground)" font-size="12" font-weight="600">Energy-Delay Product (lower = better)</text>`;
    svg += `<text x="${M.left + colW + midGap}" y="18" fill="var(--muted-foreground)" font-size="12" font-weight="600">Peak Tctl (°C) &amp; Effective MHz</text>`;

    const tx0 = M.left + colW + midGap;
    const tempBarW = colW - 122;
    for (const [thresh, col, anchor, dx] of [
      [75, "var(--warning)", "end", -4],
      [90, "var(--error)", "start", 4],
    ]) {
      const tx = tx0 + (thresh / maxTemp) * tempBarW;
      svg += `<line x1="${tx.toFixed(1)}" y1="${M.top}" x2="${tx.toFixed(1)}" y2="${H - M.bottom}" stroke="${col}" stroke-width="1" stroke-dasharray="3,3" opacity="0.65" />`;
      svg += `<text x="${(tx + dx).toFixed(1)}" y="${H - 6}" text-anchor="${anchor}" fill="${col}" font-size="12">${thresh}°C</text>`;
    }

    rows.forEach((row, i) => {
      const y = M.top + i * rowH;
      const isWinner = isNum(row.edp) && Math.abs(row.edp - minEdp) < 1e-6;
      svg += `<text x="${M.left - 8}" y="${y + 20}" text-anchor="end" fill="${isWinner ? "var(--success)" : "var(--foreground)"}" font-size="12" font-weight="600">${esc(row.label)}${isWinner ? " ★" : ""}</text>`;

      if (isNum(row.edp)) {
        const bw = (row.edp / maxEdp) * (colW - 76);
        svg += `<rect x="${M.left}" y="${y + 6}" width="${Math.max(3, bw).toFixed(1)}" height="20" rx="4" fill="${isWinner ? "var(--success)" : row.color}" opacity="0.88" />`;
        svg += `<text x="${(M.left + bw + 6).toFixed(1)}" y="${y + 20}" fill="var(--foreground)" font-size="12">${fmt(row.edp, 0)}</text>`;
      }

      if (isNum(row.tmax)) {
        const tw = (row.tmax / maxTemp) * tempBarW;
        const tColor = row.tmax >= 90 ? "var(--error)" : (row.tmax >= 75 ? "var(--warning)" : "var(--success)");
        svg += `<rect x="${tx0}" y="${y + 6}" width="${Math.max(3, tw).toFixed(1)}" height="20" rx="4" fill="${tColor}" opacity="0.88" />`;
        const freqTxt = isNum(row.freq) ? ` (${Math.round(row.freq)} MHz)` : "";
        svg += `<text x="${(tx0 + tw + 6).toFixed(1)}" y="${y + 20}" fill="var(--foreground)" font-size="12">${fmt(row.tmax, 1)} °C${esc(freqTxt)}</text>`;
      }
    });

    svg += "</svg>";
    return svg;
  }

  function renderGpuBurstLatencySvg(gpuAnalyses) {
    const valid = gpuAnalyses.filter((a) => isNum(a.burstAutoP95) || isNum(a.burstLowP95));
    if (!valid.length) return `<div class="text-xs text-[var(--muted-foreground)] py-8 text-center">No burst latency readings in GPU sweep runs.</div>`;

    const W = 720;
    const rowH = 54;
    const M = { top: 28, right: 24, bottom: 32, left: 130 };
    const H = M.top + M.bottom + valid.length * rowH;
    const pw = W - M.left - M.right;
    const maxMs = Math.max(20, ...valid.flatMap((a) => [a.burstAutoP95 || 0, a.burstLowP95 || 0, a.burstAutoMax || 0, a.burstLowMax || 0])) * 1.12;
    const sx = (v) => M.left + (v / maxMs) * pw;

    let svg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart" role="img" aria-label="GPU DPM Burst Latency Comparison">`;
    for (const t of niceTicks(0, maxMs, 6)) {
      const px = sx(t);
      svg += `<line x1="${px.toFixed(1)}" y1="${M.top}" x2="${px.toFixed(1)}" y2="${H - M.bottom}" stroke="var(--card-border)" stroke-width="1" />`;
      svg += `<text x="${px.toFixed(1)}" y="${H - 12}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12">${fmtTick(t, maxMs)} ms</text>`;
    }
    svg += `<text x="${M.left}" y="18" fill="var(--muted-foreground)" font-size="12" font-weight="600">Burst Chunk p95 Latency: DPM 'auto' vs 'low' (ms · lower = snappier UI)</text>`;

    valid.forEach((a, i) => {
      const y = M.top + i * rowH;
      svg += `<text x="${M.left - 10}" y="${y + 22}" text-anchor="end" fill="var(--foreground)" font-size="12" font-weight="600">${esc(a.ds.meta.hostname)}</text>`;
      svg += `<text x="${M.left - 10}" y="${y + 38}" text-anchor="end" fill="var(--muted-foreground)" font-size="12">${a.ds.meta.gpu_is_soc ? "APU SoC" : "dGPU"}</text>`;

      if (isNum(a.burstAutoP95)) {
        const wA = Math.max(3, sx(a.burstAutoP95) - M.left);
        const tipA = `<div class='font-semibold'>${esc(a.ds.meta.hostname)} — DPM 'auto'</div><div>Burst p50: <b>${fmt(a.burstAutoP50, 1)} ms</b> · p95: <b>${fmt(a.burstAutoP95, 1)} ms</b> · max: ${fmt(a.burstAutoMax, 1)} ms</div>`;
        svg += `<rect x="${M.left}" y="${y + 7}" width="${wA.toFixed(1)}" height="15" rx="3" fill="var(--chart-1)" opacity="0.9" data-tip="${esc(tipA)}" />`;
        svg += `<text x="${(M.left + wA + 6).toFixed(1)}" y="${y + 19}" fill="var(--foreground)" font-size="12">auto: ${fmt(a.burstAutoP95, 1)} ms</text>`;
      }
      if (isNum(a.burstLowP95)) {
        const wL = Math.max(3, sx(a.burstLowP95) - M.left);
        const tipL = `<div class='font-semibold'>${esc(a.ds.meta.hostname)} — DPM 'low'</div><div>Burst p50: <b>${fmt(a.burstLowP50, 1)} ms</b> · p95: <b>${fmt(a.burstLowP95, 1)} ms</b> · max: ${fmt(a.burstLowMax, 1)} ms</div>`;
        svg += `<rect x="${M.left}" y="${y + 26}" width="${wL.toFixed(1)}" height="15" rx="3" fill="var(--chart-3)" opacity="0.9" data-tip="${esc(tipL)}" />`;
        svg += `<text x="${(M.left + wL + 6).toFixed(1)}" y="${y + 38}" fill="var(--foreground)" font-size="12">low: ${fmt(a.burstLowP95, 1)} ms</text>`;
      }
    });

    svg += "</svg>";
    return svg;
  }

  function renderBatterySimSvg(lines, pExtCurrent) {
    const W = 720, H = 360;
    const M = { top: 24, right: 128, bottom: 48, left: 66 };
    const pw = W - M.left - M.right;
    const ph = H - M.top - M.bottom;

    if (!lines.length) {
      return `<div class="text-xs text-[var(--muted-foreground)] py-10 text-center">No fixed-work energy and duration pairs available for simulation.</div>`;
    }

    const xLo = 0, xHi = 20;
    const allY = [];
    lines.forEach((l) => {
      allY.push(l.e0);
      allY.push(l.e0 + l.dur * xHi);
    });
    const [yLo, yHi] = niceDomain(allY, false);
    const sx = (x) => M.left + ((x - xLo) / (xHi - xLo)) * pw;
    const sy = (y) => M.top + ph - ((y - yLo) / (yHi - yLo)) * ph;

    let svg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart" role="img" aria-label="Battery Platform Overhead Crossover">`;
    for (const x of [0, 4, 8, 12, 16, 20]) {
      const px = sx(x);
      svg += `<line x1="${px.toFixed(1)}" y1="${M.top}" x2="${px.toFixed(1)}" y2="${M.top + ph}" stroke="var(--card-border)" stroke-width="1" />`;
      svg += `<text x="${px.toFixed(1)}" y="${H - 26}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12">${x} W</text>`;
    }
    for (const t of niceTicks(yLo, yHi, 5)) {
      const py = sy(t);
      svg += `<line x1="${M.left}" y1="${py.toFixed(1)}" x2="${M.left + pw}" y2="${py.toFixed(1)}" stroke="var(--card-border)" stroke-width="1" />`;
      svg += `<text x="${M.left - 8}" y="${(py + 4).toFixed(1)}" text-anchor="end" fill="var(--muted-foreground)" font-size="12">${fmtTick(t, yHi - yLo)}</text>`;
    }
    svg += `<line x1="${M.left}" y1="${M.top + ph}" x2="${M.left + pw}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1.5" />`;
    svg += `<line x1="${M.left}" y1="${M.top}" x2="${M.left}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1.5" />`;
    svg += `<text x="${M.left + pw / 2}" y="${H - 6}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12">External Platform Overhead P_ext (W) — Display, RAM, VRM, Wi-Fi</text>`;
    svg += `<text x="16" y="${M.top + ph / 2}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12" transform="rotate(-90 16 ${M.top + ph / 2})">Projected Total Energy (J · lower is better)</text>`;

    const rightLabels = [];
    lines.forEach((l, i) => {
      const color = CHART_COLORS[i % CHART_COLORS.length];
      const y1 = sy(l.e0), y2 = sy(l.e0 + l.dur * xHi);
      svg += `<line x1="${sx(xLo).toFixed(1)}" y1="${y1.toFixed(1)}" x2="${sx(xHi).toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${color}" stroke-width="2.2" />`;
      rightLabels.push({ lx: sx(xHi) + 8, ly: y2 + 4, label: l.label, color });
    });

    for (const lbl of placeLabels(rightLabels, M.top + 12, M.top + ph)) {
      svg += `<text x="${lbl.lx.toFixed(1)}" y="${lbl.ly.toFixed(1)}" fill="${lbl.color}" font-size="12" font-weight="600">${esc(lbl.label)}</text>`;
    }

    const cx = sx(pExtCurrent);
    svg += `<line x1="${cx.toFixed(1)}" y1="${M.top}" x2="${cx.toFixed(1)}" y2="${M.top + ph}" stroke="var(--foreground)" stroke-width="1.5" stroke-dasharray="4,3" />`;
    lines.forEach((l, i) => {
      const color = CHART_COLORS[i % CHART_COLORS.length];
      const eAt = l.e0 + l.dur * pExtCurrent;
      const tip = `<div class='font-semibold'>${esc(l.label)} @ P_ext = ${pExtCurrent.toFixed(1)} W</div>` +
        `<div>Base Energy: ${fmt(l.e0, 1)} J + Overhead: ${fmt(l.dur * pExtCurrent, 1)} J = <b>${fmt(eAt, 1)} J</b></div>` +
        `<div>Duration: ${fmt(l.dur, 2)} s</div>`;
      svg += `<circle cx="${cx.toFixed(1)}" cy="${sy(eAt).toFixed(1)}" r="5" fill="${color}" stroke="var(--card)" stroke-width="1.5" data-tip="${esc(tip)}" />`;
    });

    svg += "</svg>";
    return svg;
  }

  function renderStitchedSpectrumSvg(spec, metric) {
    if (!spec || !spec.points.length) {
      return `<div class="text-xs text-[var(--muted-foreground)] py-10 text-center">No CPU sweep spectrum points available for this selection.</div>`;
    }
    const metricKey = metric || "energy";
    function yVal(pt) {
      if (metricKey === "time") return pt.tNorm;
      if (metricKey === "edp") return pt.edpNorm;
      if (metricKey === "power") return pt.avgW;
      return pt.eNorm;
    }
    function obsVal(o) {
      if (metricKey === "time") return o.tNormAdj;
      if (metricKey === "edp") return o.edpAdj;
      if (metricKey === "power") return o.avgW;
      return o.eNormAdj;
    }
    const yLabelMap = {
      energy: "Normalized Energy (J / 100k units · lower is better)",
      time: "Normalized Duration (s / 100k units/worker · lower is better)",
      edp: "Normalized EDP (J·s · lower is better)",
      power: "Average Power (W)"
    };
    const pts = spec.points.filter((p) => isNum(yVal(p)));
    if (!pts.length) {
      return `<div class="text-xs text-[var(--muted-foreground)] py-10 text-center">Selected metric is unavailable for ${esc(spec.hostname)}.</div>`;
    }

    const W = 760, H = 340;
    const M = { top: 40, right: 32, bottom: 50, left: 70 };
    const pw = W - M.left - M.right;
    const ph = H - M.top - M.bottom;

    const allX = pts.map((p) => p.cap_mhz);
    const allY = [];
    for (const p of pts) {
      allY.push(yVal(p));
      for (const o of p.obs) {
        const ov = obsVal(o);
        if (isNum(ov)) allY.push(ov);
      }
    }
    const [xLo, xHi] = niceDomain(allX, false);
    const [yLo, yHi] = niceDomain(allY, metricKey === "power");
    const sx = (x) => M.left + ((x - xLo) / (xHi - xLo)) * pw;
    const sy = (y) => M.top + ph - ((y - yLo) / (yHi - yLo)) * ph;

    let svg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart" role="img" aria-label="Full Stitched Frequency Spectrum">`;

    if (isNum(spec.baseCapMhz) && spec.baseCapMhz < xHi) {
      const bx = Math.max(M.left, Math.min(M.left + pw, sx(spec.baseCapMhz)));
      svg += `<rect x="${bx.toFixed(1)}" y="${M.top}" width="${Math.max(0, M.left + pw - bx).toFixed(1)}" height="${ph}" fill="var(--warning)" opacity="0.06" />`;
      svg += `<line x1="${bx.toFixed(1)}" y1="${M.top}" x2="${bx.toFixed(1)}" y2="${M.top + ph}" stroke="var(--warning)" stroke-width="1.2" stroke-dasharray="4,4" opacity="0.8" />`;
      svg += `<text x="${Math.min(M.left + pw - 4, bx + 5).toFixed(1)}" y="${M.top + 15}" fill="var(--warning)" font-size="12" font-weight="600">Boost Zone (&gt;${Math.round(spec.baseCapMhz)} MHz)</text>`;
    }

    let lastTickX = -999;
    for (const t of niceTicks(xLo, xHi, 7)) {
      const gx = sx(t);
      svg += `<line x1="${gx.toFixed(1)}" y1="${M.top}" x2="${gx.toFixed(1)}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1" stroke-dasharray="2,3" opacity="0.55" />`;
      if (gx - lastTickX >= 48 && gx <= M.left + pw - 16) {
        svg += `<text x="${gx.toFixed(1)}" y="${M.top + ph + 18}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12">${Math.round(t)}</text>`;
        lastTickX = gx;
      }
    }
    for (const t of niceTicks(yLo, yHi, 5)) {
      const gy = sy(t);
      svg += `<line x1="${M.left}" y1="${gy.toFixed(1)}" x2="${M.left + pw}" y2="${gy.toFixed(1)}" stroke="var(--border)" stroke-width="1" stroke-dasharray="2,3" opacity="0.55" />`;
      svg += `<text x="${M.left - 8}" y="${(gy + 4).toFixed(1)}" text-anchor="end" fill="var(--muted-foreground)" font-size="12">${fmtTick(t, yHi - yLo)}</text>`;
    }
    svg += `<line x1="${M.left}" y1="${M.top + ph}" x2="${M.left + pw}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1.2" />`;
    svg += `<line x1="${M.left}" y1="${M.top}" x2="${M.left}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1.2" />`;

    svg += `<text x="${M.left + pw / 2}" y="${H - 8}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12">Requested CPU Frequency Cap (MHz)</text>`;
    svg += `<text x="16" y="${M.top + ph / 2}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12" transform="rotate(-90 16 ${M.top + ph / 2})">${esc(yLabelMap[metricKey])}</text>`;

    const linePts = pts.map((p) => `${sx(p.cap_mhz).toFixed(1)},${sy(yVal(p)).toFixed(1)}`).join(" ");
    svg += `<polyline fill="none" stroke="var(--foreground)" stroke-width="2.2" opacity="0.85" points="${linePts}" />`;

    if (metricKey === "energy" && spec.voltageCliff) {
      const p1 = spec.voltageCliff.fromPt;
      const p2 = spec.voltageCliff.toPt;
      svg += `<line x1="${sx(p1.cap_mhz).toFixed(1)}" y1="${sy(p1.eNorm).toFixed(1)}" x2="${sx(p2.cap_mhz).toFixed(1)}" y2="${sy(p2.eNorm).toFixed(1)}" stroke="var(--error)" stroke-width="3.2" opacity="0.9" />`;
    }

    const bestPt = metricKey === "time"
      ? spec.bestPerfPt
      : (metricKey === "edp" ? spec.minEdpPt : (metricKey === "power" ? pts.slice().sort((a, b) => a.avgW - b.avgW)[0] : spec.minEnergyPt));

    for (const p of pts) {
      const cx = sx(p.cap_mhz);
      const cy = sy(yVal(p));
      for (const o of p.obs) {
        const ov = obsVal(o);
        if (!isNum(ov)) continue;
        const oy = sy(ov);
        const tip = `<div class='font-semibold'>${esc(p.label)} (${p.cap_mhz} MHz)</div>` +
          `<div>Sweep: ${esc(o.sweepLabel)} (${esc(o.powerSrc)})</div>` +
          `<div>Value: <b>${fmt(ov, 1)}</b> · Mean W: ${fmt(o.avgW, 2)} W</div>` +
          `<div>Effective f_peak: ${isNum(o.fPeak) ? `${Math.round(o.fPeak)} MHz` : "n/a"} · Tmax: ${fmt(o.tempMax, 1)} °C</div>`;
        svg += `<circle cx="${cx.toFixed(1)}" cy="${oy.toFixed(1)}" r="4.8" fill="${o.color}" stroke="var(--card)" stroke-width="1.3" data-tip="${esc(tip)}" />`;
      }
      if (bestPt && p.bucket === bestPt.bucket) {
        svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="9" fill="none" stroke="var(--success)" stroke-width="2" />`;
        const lx = Math.max(M.left + 32, Math.min(M.left + pw - 36, cx));
        const ly = Math.max(M.top + 16, cy - 12);
        svg += `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" fill="var(--success)" font-size="12" font-weight="600">★ ${esc(p.label)}</text>`;
      }
    }

    svg += "</svg>";
    return svg;
  }

  function renderCapSaturationSvg(spec) {
    const pts = (spec && spec.points || []).filter((p) => isNum(p.cap_mhz) && isNum(p.fPeak));
    if (!pts.length) {
      return `<div class="text-xs text-[var(--muted-foreground)] py-10 text-center">Frequency telemetry unavailable for cap saturation analysis.</div>`;
    }
    const W = 560, H = 320;
    const M = { top: 36, right: 28, bottom: 48, left: 66 };
    const pw = W - M.left - M.right;
    const ph = H - M.top - M.bottom;

    const allX = pts.map((p) => p.cap_mhz);
    const allY = pts.flatMap((p) => [p.cap_mhz, p.fPeak, isNum(p.fMean) ? p.fMean : p.fPeak]);
    const [xLo, xHi] = niceDomain(allX, false);
    const [yLo, yHi] = niceDomain(allY, false);
    const sx = (x) => M.left + ((x - xLo) / (xHi - xLo)) * pw;
    const sy = (y) => M.top + ph - ((y - yLo) / (yHi - yLo)) * ph;

    let svg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart" role="img" aria-label="Requested Cap vs Effective Frequency">`;
    let lastTickX = -999;
    for (const t of niceTicks(xLo, xHi, 6)) {
      const gx = sx(t);
      svg += `<line x1="${gx.toFixed(1)}" y1="${M.top}" x2="${gx.toFixed(1)}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1" stroke-dasharray="2,3" opacity="0.55" />`;
      if (gx - lastTickX >= 48 && gx <= M.left + pw - 16) {
        svg += `<text x="${gx.toFixed(1)}" y="${M.top + ph + 18}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12">${Math.round(t)}</text>`;
        lastTickX = gx;
      }
    }
    for (const t of niceTicks(yLo, yHi, 5)) {
      const gy = sy(t);
      svg += `<line x1="${M.left}" y1="${gy.toFixed(1)}" x2="${M.left + pw}" y2="${gy.toFixed(1)}" stroke="var(--border)" stroke-width="1" stroke-dasharray="2,3" opacity="0.55" />`;
      svg += `<text x="${M.left - 8}" y="${(gy + 4).toFixed(1)}" text-anchor="end" fill="var(--muted-foreground)" font-size="12">${Math.round(t)}</text>`;
    }
    svg += `<line x1="${M.left}" y1="${M.top + ph}" x2="${M.left + pw}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1.2" />`;
    svg += `<line x1="${M.left}" y1="${M.top}" x2="${M.left}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1.2" />`;
    svg += `<text x="${M.left + pw / 2}" y="${H - 8}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12">Requested Cap (MHz)</text>`;
    svg += `<text x="16" y="${M.top + ph / 2}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12" transform="rotate(-90 16 ${M.top + ph / 2})">Measured Effective Clock (MHz)</text>`;

    const diagMin = Math.max(xLo, yLo);
    const diagMax = Math.min(xHi, yHi);
    if (diagMax > diagMin) {
      svg += `<line x1="${sx(diagMin).toFixed(1)}" y1="${sy(diagMin).toFixed(1)}" x2="${sx(diagMax).toFixed(1)}" y2="${sy(diagMax).toFixed(1)}" stroke="var(--muted-foreground)" stroke-width="1.4" stroke-dasharray="5,4" opacity="0.7" />`;
      svg += `<text x="${(sx(diagMax) - 6).toFixed(1)}" y="${Math.max(M.top + 14, sy(diagMax) + 14).toFixed(1)}" text-anchor="end" fill="var(--muted-foreground)" font-size="12">Ideal 100% Cap Realized</text>`;
    }

    const peakLine = pts.map((p) => `${sx(p.cap_mhz).toFixed(1)},${sy(p.fPeak).toFixed(1)}`).join(" ");
    svg += `<polyline fill="none" stroke="var(--chart-1)" stroke-width="2.4" points="${peakLine}" />`;

    const meanPts = pts.filter((p) => isNum(p.fMean));
    if (meanPts.length >= 2) {
      const meanLine = meanPts.map((p) => `${sx(p.cap_mhz).toFixed(1)},${sy(p.fMean).toFixed(1)}`).join(" ");
      svg += `<polyline fill="none" stroke="var(--chart-2)" stroke-width="1.8" stroke-dasharray="4,3" points="${meanLine}" />`;
    }

    for (const p of pts) {
      const cx = sx(p.cap_mhz);
      const py = sy(p.fPeak);
      if (isNum(p.capGapMhz) && p.capGapMhz > 150) {
        const iy = sy(p.cap_mhz);
        svg += `<line x1="${cx.toFixed(1)}" y1="${iy.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${py.toFixed(1)}" stroke="var(--warning)" stroke-width="2" stroke-dasharray="3,2" opacity="0.85" />`;
      }
      const pctRealized = p.cap_mhz > 0 ? (p.fPeak / p.cap_mhz) * 100 : null;
      const tip = `<div class='font-semibold'>${esc(p.label)} (${p.cap_mhz} MHz cap)</div>` +
        `<div>Peak Core Mean: <b>${Math.round(p.fPeak)} MHz</b> (${pctRealized ? pctRealized.toFixed(1) : "?"}%)</div>` +
        `<div>All-Core Mean: ${isNum(p.fMean) ? `${Math.round(p.fMean)} MHz` : "n/a"}</div>` +
        `<div>Gap vs Cap: <b>${isNum(p.capGapMhz) ? `${p.capGapMhz > 0 ? "-" : "+"}${Math.abs(Math.round(p.capGapMhz))} MHz` : "n/a"}</b></div>`;
      svg += `<circle cx="${cx.toFixed(1)}" cy="${py.toFixed(1)}" r="5" fill="var(--chart-1)" stroke="var(--card)" stroke-width="1.4" data-tip="${esc(tip)}" />`;
      if (isNum(p.fMean)) {
        svg += `<circle cx="${cx.toFixed(1)}" cy="${sy(p.fMean).toFixed(1)}" r="3.8" fill="var(--chart-2)" stroke="var(--card)" stroke-width="1.2" data-tip="${esc(tip)}" />`;
      }
    }
    svg += "</svg>";
    return svg;
  }

  function renderThermalStressSvg(spec) {
    const pts = (spec && spec.points || []).filter((p) => isNum(p.tempMax));
    if (!pts.length) {
      return `<div class="text-xs text-[var(--muted-foreground)] py-10 text-center">Thermal telemetry unavailable for this selection.</div>`;
    }
    const rowH = 34;
    const W = 560;
    const M = { top: 36, right: 24, bottom: 28, left: 90 };
    const H = Math.max(180, M.top + M.bottom + pts.length * rowH);
    const midGap = 24;
    const tempColW = 246;
    const tempBarW = tempColW - 58;
    const cdX0 = M.left + tempColW + midGap;
    const cdColW = W - cdX0 - M.right;
    const cdBarW = Math.max(50, cdColW - 54);

    const maxTemp = Math.max(95, ...pts.map((p) => p.tempMax || 0)) * 1.05;
    const maxCd = Math.max(5, ...pts.map((p) => p.cooldownS || 0));

    let svg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart" role="img" aria-label="Thermal Range and Cooldown Stress">`;
    svg += `<text x="${M.left}" y="18" fill="var(--muted-foreground)" font-size="12" font-weight="600">T_start → T_max (°C)</text>`;
    svg += `<text x="${cdX0}" y="18" fill="var(--muted-foreground)" font-size="12" font-weight="600">Cooldown Time (s)</text>`;

    for (const [thresh, col, anchor, dx] of [
      [75, "var(--warning)", "end", -4],
      [90, "var(--error)", "start", 4]
    ]) {
      const tx = M.left + (thresh / maxTemp) * tempBarW;
      svg += `<line x1="${tx.toFixed(1)}" y1="${M.top}" x2="${tx.toFixed(1)}" y2="${H - M.bottom}" stroke="${col}" stroke-width="1" stroke-dasharray="3,3" opacity="0.65" />`;
      svg += `<text x="${(tx + dx).toFixed(1)}" y="${H - 6}" text-anchor="${anchor}" fill="${col}" font-size="12">${thresh}°C</text>`;
    }

    pts.forEach((p, idx) => {
      const y = M.top + idx * rowH;
      svg += `<text x="${M.left - 8}" y="${y + 18}" text-anchor="end" fill="var(--foreground)" font-size="12" font-weight="600">${esc(p.label)}</text>`;

      const t0 = isNum(p.tempStart) ? p.tempStart : 0;
      const xStart = M.left + (t0 / maxTemp) * tempBarW;
      const xEnd = M.left + (p.tempMax / maxTemp) * tempBarW;
      const tColor = p.tempMax >= 90 ? "var(--error)" : (p.tempMax >= 75 ? "var(--warning)" : "var(--success)");
      const tip = `<div class='font-semibold'>${esc(p.label)} (${p.cap_mhz} MHz)</div>` +
        `<div>Temp: ${fmt(p.tempStart, 1)} °C → <b>${fmt(p.tempMax, 1)} °C</b> (ΔT +${fmt(p.tempDelta, 1)} °C)</div>` +
        `<div>Cooldown wait: <b>${isNum(p.cooldownS) ? `${fmt(p.cooldownS, 1)} s` : "0 s"}</b></div>`;

      svg += `<rect x="${M.left}" y="${y + 6}" width="${Math.max(3, xStart - M.left).toFixed(1)}" height="16" rx="3" fill="var(--secondary)" opacity="0.9" />`;
      svg += `<rect x="${xStart.toFixed(1)}" y="${y + 6}" width="${Math.max(4, xEnd - xStart).toFixed(1)}" height="16" rx="3" fill="${tColor}" opacity="0.88" data-tip="${esc(tip)}" />`;
      const deltaTxt = isNum(p.tempDelta) ? ` (+${p.tempDelta.toFixed(0)})` : "";
      svg += `<text x="${(xEnd + 5).toFixed(1)}" y="${y + 18}" fill="var(--foreground)" font-size="12">${fmt(p.tempMax, 1)}°${esc(deltaTxt)}</text>`;

      if (isNum(p.cooldownS) && p.cooldownS > 0) {
        const cw = (p.cooldownS / maxCd) * cdBarW;
        svg += `<rect x="${cdX0}" y="${y + 6}" width="${Math.max(4, cw).toFixed(1)}" height="16" rx="3" fill="var(--chart-4)" opacity="0.88" data-tip="${esc(tip)}" />`;
        svg += `<text x="${(cdX0 + cw + 5).toFixed(1)}" y="${y + 18}" fill="var(--foreground)" font-size="12">${fmt(p.cooldownS, 1)}s</text>`;
      } else {
        svg += `<text x="${cdX0}" y="${y + 18}" fill="var(--muted-foreground)" font-size="12">0s</text>`;
      }
    });

    svg += "</svg>";
    return svg;
  }

  function renderAcBatSvg(cmp, mode) {
    if (!cmp || !cmp.available) return "";
    const isEnergy = mode === "energy";
    const W = 560, H = 300;
    const M = { top: 36, right: 28, bottom: 48, left: 68 };
    const pw = W - M.left - M.right;
    const ph = H - M.top - M.bottom;

    const acPts = cmp.ac.points.filter((p) => isNum(isEnergy ? p.eNorm : p.fPeak));
    const batPts = cmp.bat.points.filter((p) => isNum(isEnergy ? p.eNorm : p.fPeak));
    const allX = [...acPts, ...batPts].map((p) => p.cap_mhz);
    const allY = [...acPts, ...batPts].map((p) => isEnergy ? p.eNorm : p.fPeak);
    if (!allX.length || !allY.length) return "";

    const [xLo, xHi] = niceDomain(allX, false);
    const [yLo, yHi] = niceDomain(allY, false);
    const sx = (x) => M.left + ((x - xLo) / (xHi - xLo)) * pw;
    const sy = (y) => M.top + ph - ((y - yLo) / (yHi - yLo)) * ph;

    let svg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart" role="img" aria-label="AC vs Battery Comparison">`;
    let lastTickX = -999;
    for (const t of niceTicks(xLo, xHi, 6)) {
      const gx = sx(t);
      svg += `<line x1="${gx.toFixed(1)}" y1="${M.top}" x2="${gx.toFixed(1)}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1" stroke-dasharray="2,3" opacity="0.55" />`;
      if (gx - lastTickX >= 48 && gx <= M.left + pw - 16) {
        svg += `<text x="${gx.toFixed(1)}" y="${M.top + ph + 18}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12">${Math.round(t)}</text>`;
        lastTickX = gx;
      }
    }
    for (const t of niceTicks(yLo, yHi, 5)) {
      const gy = sy(t);
      svg += `<line x1="${M.left}" y1="${gy.toFixed(1)}" x2="${M.left + pw}" y2="${gy.toFixed(1)}" stroke="var(--border)" stroke-width="1" stroke-dasharray="2,3" opacity="0.55" />`;
      svg += `<text x="${M.left - 8}" y="${(gy + 4).toFixed(1)}" text-anchor="end" fill="var(--muted-foreground)" font-size="12">${fmtTick(t, yHi - yLo)}</text>`;
    }
    svg += `<line x1="${M.left}" y1="${M.top + ph}" x2="${M.left + pw}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1.2" />`;
    svg += `<line x1="${M.left}" y1="${M.top}" x2="${M.left}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1.2" />`;
    svg += `<text x="${M.left + pw / 2}" y="${H - 8}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12">Requested CPU Cap (MHz)</text>`;
    svg += `<text x="16" y="${M.top + ph / 2}" text-anchor="middle" fill="var(--muted-foreground)" font-size="12" transform="rotate(-90 16 ${M.top + ph / 2})">${isEnergy ? "Normalized RAPL Energy (J / 100k)" : "Effective Peak Clock (MHz)"}</text>`;

    svg += `<text x="${M.left + 8}" y="20" fill="var(--chart-1)" font-size="12" font-weight="600">● AC Mains</text>`;
    svg += `<text x="${M.left + 96}" y="20" fill="var(--chart-2)" font-size="12" font-weight="600">● Battery (BAT)</text>`;

    if (acPts.length >= 2) {
      svg += `<polyline fill="none" stroke="var(--chart-1)" stroke-width="2.4" points="${acPts.map((p) => `${sx(p.cap_mhz).toFixed(1)},${sy(isEnergy ? p.eNorm : p.fPeak).toFixed(1)}`).join(" ")}" />`;
    }
    if (batPts.length >= 2) {
      svg += `<polyline fill="none" stroke="var(--chart-2)" stroke-width="2.4" stroke-dasharray="5,3" points="${batPts.map((p) => `${sx(p.cap_mhz).toFixed(1)},${sy(isEnergy ? p.eNorm : p.fPeak).toFixed(1)}`).join(" ")}" />`;
    }

    for (const row of cmp.paired) {
      for (const [srcLabel, pt, col] of [["AC", row.ac, "var(--chart-1)"], ["BAT", row.bat, "var(--chart-2)"]]) {
        if (!pt) continue;
        const val = isEnergy ? pt.eNorm : pt.fPeak;
        if (!isNum(val)) continue;
        const tip = `<div class='font-semibold'>${esc(row.label)} (${row.cap_mhz} MHz) — ${srcLabel}</div>` +
          `<div>RAPL Energy: <b>${fmt(pt.eNorm, 1)} J/100k</b> · Time: ${fmt(pt.tNorm, 2)} s</div>` +
          `<div>Peak Clock: ${isNum(pt.fPeak) ? `${Math.round(pt.fPeak)} MHz` : "n/a"} · Tmax: ${fmt(pt.tempMax, 1)} °C</div>` +
          (isNum(row.energyDeltaPct) ? `<div>BAT vs AC Energy: <b>${fmtDelta(row.energyDeltaPct)}</b></div>` : "");
        svg += `<circle cx="${sx(pt.cap_mhz).toFixed(1)}" cy="${sy(val).toFixed(1)}" r="4.8" fill="${col}" stroke="var(--card)" stroke-width="1.4" data-tip="${esc(tip)}" />`;
      }
    }
    svg += "</svg>";
    return svg;
  }

  function renderCompareBarsAndStripSvg(selectedRuns, workload, metricKey) {
    const W = 720, H = 330;
    const M = { top: 24, right: 24, bottom: 52, left: 68 };
    const pw = W - M.left - M.right;
    const ph = H - M.top - M.bottom;

    function extractVal(ds, r) {
      if (metricKey === "norm_energy") {
        const e = getEnergyRaw(r, ds.meta.gpu_is_soc ? "rapl" : "total");
        return isNum(e) ? e * normFactorEnergy(ds, r, true) : null;
      }
      if (metricKey === "rapl_norm") {
        return isNum(r.rapl_j) ? r.rapl_j * normFactorEnergy(ds, r, true) : null;
      }
      if (metricKey === "throughput") {
        const u = totalWorkUnitsForRun(ds, r);
        return (u && isNum(r.dur_s) && r.dur_s > 0) ? (u / r.dur_s) : null;
      }
      if (metricKey === "efficiency") {
        const e = getEnergyRaw(r, ds.meta.gpu_is_soc ? "rapl" : "total");
        const u = totalWorkUnitsForRun(ds, r);
        return (u && isNum(e) && e > 0) ? (u / e) : null;
      }
      if (metricKey === "rapl_w") return isNum(r.rapl_w) ? r.rapl_w : null;
      if (metricKey === "gpu_w") return isNum(r.gpu_w) ? r.gpu_w : null;
      if (metricKey === "total_w") return isNum(r.total_w) ? r.total_w : null;
      if (metricKey === "p95") return isNum(r.p95) ? r.p95 : null;
      if (metricKey === "tmax") return isNum(r.tmax) ? r.tmax : null;
      return null;
    }

    const pointOrder = [];
    const seenKeys = new Set();
    for (const ds of selectedRuns) {
      for (const g of groupPoints(ds, workload)) {
        if (!seenKeys.has(g.key)) {
          seenKeys.add(g.key);
          pointOrder.push({ key: g.key, label: g.label });
        }
      }
    }

    if (!pointOrder.length) {
      return {
        barsSvg: `<div class="text-xs text-[var(--muted-foreground)] py-8 text-center">No measurements for workload '${esc(workload)}' across these runs. If comparing GPU sweeps, switch Workload to <b>IDLE</b> or <b>BURST</b>.</div>`,
        stripSvg: ""
      };
    }

    const allVals = [];
    const matrix = pointOrder.map((pt) => {
      const cells = selectedRuns.map((ds) => {
        const grp = groupPoints(ds, workload).find((g) => g.key === pt.key);
        if (!grp) return null;
        const vals = grp.runs.map((r) => ({ rep: r.rep, val: extractVal(ds, r), r })).filter((x) => isNum(x.val));
        if (!vals.length) return null;
        const st = stats(vals.map((x) => x.val));
        allVals.push(st.min, st.max);
        return { ds, stats: st, reps: vals };
      });
      return { pt, cells };
    });

    if (!allVals.length) {
      return { barsSvg: `<div class="text-xs text-[var(--muted-foreground)] py-8 text-center">Selected metric is unavailable for ${esc(workload)}.</div>`, stripSvg: "" };
    }

    const [yLo, yHi] = niceDomain(allVals, metricKey !== "tmax");
    const sy = (y) => M.top + ph - ((y - yLo) / (yHi - yLo)) * ph;

    let barsSvg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart" role="img" aria-label="Cross-Run Grouped Comparison">`;
    for (const t of niceTicks(yLo, yHi, 5)) {
      const y = sy(t);
      barsSvg += `<line x1="${M.left}" y1="${y.toFixed(1)}" x2="${M.left + pw}" y2="${y.toFixed(1)}" stroke="var(--card-border)" stroke-width="1" />`;
      barsSvg += `<text x="${M.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--muted-foreground)" font-size="12">${fmtTick(t, yHi - yLo)}</text>`;
    }
    barsSvg += `<line x1="${M.left}" y1="${M.top + ph}" x2="${M.left + pw}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1.5" />`;

    const groupW = pw / matrix.length;
    const nRuns = selectedRuns.length;
    const bw = Math.min(34, (groupW - 14) / Math.max(1, nRuns));

    matrix.forEach((row, i) => {
      const gx = M.left + i * groupW;
      const startX = gx + (groupW - bw * nRuns - (nRuns - 1) * 4) / 2;
      row.cells.forEach((cell, j) => {
        if (!cell) return;
        const color = CHART_COLORS[j % CHART_COLORS.length];
        const bx = startX + j * (bw + 4);
        const by = sy(cell.stats.median);
        const bh = Math.max(1, (M.top + ph) - by);
        const tip = `<div class='font-semibold'>${esc(cell.ds.meta.hostname)} (${esc(shortDate(cell.ds.meta.timestamp))}) · ${esc(row.pt.label)}</div>` +
          `<div>Median: <b>${fmt(cell.stats.median, 2)}</b> [${fmt(cell.stats.min, 2)}–${fmt(cell.stats.max, 2)}]</div>`;
        barsSvg += `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="3" fill="${color}" opacity="0.88" data-tip="${esc(tip)}" />`;
        const cx = bx + bw / 2;
        barsSvg += `<line x1="${cx.toFixed(1)}" y1="${sy(cell.stats.max).toFixed(1)}" x2="${cx.toFixed(1)}" y2="${sy(cell.stats.min).toFixed(1)}" stroke="var(--foreground)" stroke-width="1.5" pointer-events="none" />`;
      });
      barsSvg += `<text x="${(gx + groupW / 2).toFixed(1)}" y="${H - 28}" text-anchor="middle" fill="var(--foreground)" font-size="12">${esc(row.pt.label)}</text>`;
    });

    selectedRuns.forEach((ds, j) => {
      const lx = M.left + j * 165;
      if (lx + 140 <= W) {
        barsSvg += `<rect x="${lx}" y="${H - 14}" width="10" height="10" rx="2" fill="${CHART_COLORS[j % CHART_COLORS.length]}" />`;
        barsSvg += `<text x="${lx + 14}" y="${H - 5}" fill="var(--muted-foreground)" font-size="12">${esc(ds.meta.hostname)} ${esc(shortTime(ds.meta.timestamp))}</text>`;
      }
    });
    barsSvg += "</svg>";

    const [sLo, sHi] = niceDomain(allVals, false);
    const syS = (y) => M.top + ph - ((y - sLo) / (sHi - sLo)) * ph;
    let stripSvg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart" role="img" aria-label="Repetition Stability Strip Plot">`;
    for (const t of niceTicks(sLo, sHi, 5)) {
      const y = syS(t);
      stripSvg += `<line x1="${M.left}" y1="${y.toFixed(1)}" x2="${M.left + pw}" y2="${y.toFixed(1)}" stroke="var(--card-border)" stroke-width="1" />`;
      stripSvg += `<text x="${M.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--muted-foreground)" font-size="12">${fmtTick(t, sHi - sLo)}</text>`;
    }
    stripSvg += `<line x1="${M.left}" y1="${M.top + ph}" x2="${M.left + pw}" y2="${M.top + ph}" stroke="var(--border)" stroke-width="1.5" />`;

    matrix.forEach((row, i) => {
      const gx = M.left + i * groupW;
      row.cells.forEach((cell, j) => {
        if (!cell) return;
        const color = CHART_COLORS[j % CHART_COLORS.length];
        const laneW = groupW / Math.max(1, nRuns);
        const laneCenter = gx + j * laneW + laneW / 2;
        cell.reps.forEach((item, k) => {
          const offset = (k - (cell.reps.length - 1) / 2) * 10;
          const cx = laneCenter + offset;
          const cy = syS(item.val);
          const tip = `<div class='font-semibold'>${esc(cell.ds.meta.hostname)} (${esc(shortDate(cell.ds.meta.timestamp))}) · ${esc(row.pt.label)} · Rep ${item.rep + 1}</div>` +
            `<div>Value: <b>${fmt(item.val, 2)}</b> | T0: ${fmt(item.r.t0, 1)} °C | Tmax: ${fmt(item.r.tmax, 1)} °C</div>`;
          stripSvg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="5" fill="${color}" stroke="var(--card)" stroke-width="1.2" opacity="0.85" class="cursor-pointer" data-tip="${esc(tip)}" />`;
        });
      });
      stripSvg += `<text x="${(gx + groupW / 2).toFixed(1)}" y="${H - 28}" text-anchor="middle" fill="var(--foreground)" font-size="12">${esc(row.pt.label)}</text>`;
    });
    stripSvg += "</svg>";

    return { barsSvg, stripSvg };
  }

  // ---------------------------------------------------------------------------
  // Analytical Insights Engine
  // ---------------------------------------------------------------------------
  function computeInsights(ds) {
    const insights = [];
    const basis = ds.meta.gpu_is_soc ? "rapl" : "total";

    for (const wl of ["st", "mt"]) {
      const pts = groupPoints(ds, wl);
      if (pts.length < 2) continue;

      const summarized = pts.map((p) => {
        const eMed = median(p.runs.map((r) => getEnergyRaw(r, basis)));
        const tMed = median(p.runs.map((r) => r.dur_s));
        return { p, eMed, tMed, edp: (isNum(eMed) && isNum(tMed)) ? eMed * tMed : null };
      }).filter((x) => isNum(x.eMed) && isNum(x.tMed));

      if (summarized.length >= 2) {
        const bestE = summarized.slice().sort((a, b) => a.eMed - b.eMed)[0];
        const lowestCap = summarized.slice().sort((a, b) => (a.p.cap_mhz || 1e9) - (b.p.cap_mhz || 1e9))[0];
        if (lowestCap.p.key !== bestE.p.key && lowestCap.eMed > bestE.eMed * 1.15 && lowestCap.tMed > bestE.tMed * 1.25) {
          const pctMore = ((lowestCap.eMed - bestE.eMed) / bestE.eMed) * 100;
          const pctSlow = ((lowestCap.tMed - bestE.tMed) / bestE.tMed) * 100;
          insights.push({
            tone: "warning",
            title: `Race-to-idle penalty on ${wl.toUpperCase()} at ${lowestCap.p.cap_mhz || "?"} MHz (${lowestCap.p.label})`,
            body: `Capping at ${lowestCap.p.label} spends +${pctMore.toFixed(1)}% energy (${lowestCap.eMed.toFixed(1)} J vs ${bestE.eMed.toFixed(1)} J at ${bestE.p.label}) because running +${pctSlow.toFixed(1)}% longer multiplies static chip power.`
          });
        }
      }

      if (ds.meta.mode === "ab") {
        const psOff = summarized.find((x) => x.p.profile === "power-saver" && x.p.condition === "off");
        const balOn = summarized.find((x) => x.p.profile === "balanced" && x.p.condition === "on");
        if (psOff && balOn && psOff.eMed < balOn.eMed && psOff.tMed < balOn.tMed) {
          insights.push({
            tone: "info",
            title: `Profile scale inversion on ${wl.toUpperCase()}`,
            body: `power-saver OFF (${psOff.eMed.toFixed(1)} J in ${psOff.tMed.toFixed(2)} s) strictly beats balanced ON (${balOn.eMed.toFixed(1)} J in ${balOn.tMed.toFixed(2)} s) on both energy and speed.`
          });
        }
      }
    }

    const idlePts = groupPoints(ds, "idle");
    const lowGpu = idlePts.filter((p) => p.gpu_dpm === "low");
    const autoGpu = idlePts.filter((p) => p.gpu_dpm === "auto");
    if (lowGpu.length && autoGpu.length) {
      const lowW = median(lowGpu.flatMap((p) => p.runs.map((r) => r.gpu_w)));
      const autoW = median(autoGpu.flatMap((p) => p.runs.map((r) => r.gpu_w)));
      if (isNum(lowW) && isNum(autoW)) {
        const diff = lowW - autoW;
        const confounded = lowGpu[0].cap_mhz !== autoGpu[0].cap_mhz;
        insights.push({
          tone: diff < -1.0 ? "success" : "info",
          title: `AMDGPU DPM 'low' idle impact: ${diff >= 0 ? "+" : ""}${diff.toFixed(2)} W`,
          body: `Median GPU PPT is ${lowW.toFixed(2)} W under DPM='low' vs ${autoW.toFixed(2)} W under 'auto'` +
            (confounded ? " (note: CPU cap also changed between these cells; run --mode sweep --sweep-gpu auto,low to isolate)." : ".")
        });
      }
    }

    if (ds.meta.mode === "ab") {
      const psOff = ds.cells.find((c) => c.profile === "power-saver" && c.condition === "off");
      const psOn = ds.cells.find((c) => c.profile === "power-saver" && c.condition === "on");
      if (psOff && psOn && psOff.boost === 0 && psOn.boost === 0) {
        insights.push({
          tone: "info",
          title: "Redundant CPU boost override in power-saver",
          body: "power-profiles-daemon already sets boost=0 in power-saver OFF, so disabling boost in the tuner for power-saver is redundant."
        });
      }
    }

    return insights;
  }

  // ---------------------------------------------------------------------------
  // Glossary Modal Logic
  // ---------------------------------------------------------------------------
  function renderGlossaryList() {
    const container = document.getElementById("glossary-list");
    if (!container) return;
    const q = state.glossaryQuery.trim().toLowerCase();
    const matches = GLOSSARY_TERMS.filter((g) => {
      if (!q) return true;
      return (
        g.key.toLowerCase().includes(q) ||
        g.term.toLowerCase().includes(q) ||
        g.short.toLowerCase().includes(q) ||
        g.detail.toLowerCase().includes(q) ||
        g.why.toLowerCase().includes(q)
      );
    });

    if (!matches.length) {
      container.innerHTML = `<div class="text-xs text-[var(--muted-foreground)] py-8 text-center">No glossary terms match '${esc(state.glossaryQuery)}'.</div>`;
      return;
    }

    container.innerHTML = matches.map((g) => {
      const focused = state.glossaryFocusKey === g.key;
      return `<div id="glossary-item-${esc(g.key)}" class="p-3 rounded-lg bg-[var(--secondary)] border ${focused ? "border-[var(--primary)] bg-[var(--accent)]" : "border-[var(--card-border)]"} space-y-1">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-xs font-semibold text-[var(--foreground)]">${esc(g.term)}</span>
          <span class="text-xs px-2 py-0.5 rounded-full bg-[var(--card)] border border-[var(--card-border)] text-[var(--muted-foreground)]">${esc(g.direction)}</span>
        </div>
        <div class="text-xs font-medium text-[var(--primary)]">${esc(g.short)}</div>
        <div class="text-xs text-[var(--muted-foreground)]">${esc(g.detail)}</div>
        <div class="text-xs text-[var(--foreground)] pt-0.5"><span class="text-[var(--muted-foreground)]">Why it matters:</span> ${esc(g.why)}</div>
      </div>`;
    }).join("");

    if (state.glossaryFocusKey) {
      const targetEl = document.getElementById(`glossary-item-${state.glossaryFocusKey}`);
      if (targetEl && targetEl.scrollIntoView) {
        targetEl.scrollIntoView({ block: "nearest" });
      }
    }
  }

  function openGlossary(focusKey) {
    const modal = document.getElementById("glossary-modal");
    if (!modal) return;
    state.glossaryFocusKey = focusKey || null;
    if (focusKey) state.glossaryQuery = "";
    const input = document.getElementById("glossary-search");
    if (input) input.value = state.glossaryQuery;
    modal.classList.remove("hidden");
    renderGlossaryList();
  }

  function closeGlossary() {
    const modal = document.getElementById("glossary-modal");
    if (modal) modal.classList.add("hidden");
  }

  function isPanelOpen(key, fallback) {
    return state.panelOpen[key] !== undefined ? Boolean(state.panelOpen[key]) : (fallback !== undefined ? fallback : true);
  }

  function renderPanelPill(key, label, fallback = true) {
    const open = isPanelOpen(key, fallback);
    const cls = open
      ? "bg-[var(--primary)] text-[var(--primary-foreground)] border-[var(--primary)]"
      : "bg-[var(--secondary)] text-[var(--muted-foreground)] border-[var(--border)] hover:border-[var(--primary)]";
    return `<button type="button" data-panel-pill="${esc(key)}" data-pill-label="${esc(label)}" aria-pressed="${open}" class="text-xs font-medium px-2.5 py-0.5 rounded-lg border transition ${cls}">${open ? "✓" : "+"} ${esc(label)}</button>`;
  }

  function syncPanelPill(pillRoot, key, open) {
    if (!pillRoot) return;
    for (const pill of pillRoot.querySelectorAll(`[data-panel-pill="${key}"]`)) {
      const lbl = pill.getAttribute("data-pill-label") || pill.textContent.replace(/^[✓+]\s*/, "");
      pill.setAttribute("aria-pressed", open ? "true" : "false");
      pill.classList.toggle("bg-[var(--primary)]", open);
      pill.classList.toggle("text-[var(--primary-foreground)]", open);
      pill.classList.toggle("border-[var(--primary)]", open);
      pill.classList.toggle("bg-[var(--secondary)]", !open);
      pill.classList.toggle("text-[var(--muted-foreground)]", !open);
      pill.classList.toggle("border-[var(--border)]", !open);
      pill.classList.toggle("hover:border-[var(--primary)]", !open);
      pill.textContent = `${open ? "✓" : "+"} ${lbl}`;
    }
  }

  function setCollapsibleState(scopeEl, pillRoot, key, open, persistFn) {
    if (persistFn) persistFn(open);
    if (scopeEl) {
      for (const det of scopeEl.querySelectorAll(`details[data-panel-key="${key}"]`)) {
        det.open = open;
      }
      for (const btn of scopeEl.querySelectorAll(`[data-collapse-toggle="${key}"]`)) {
        btn.setAttribute("aria-expanded", open ? "true" : "false");
        const card = btn.closest("[data-panel-key], [data-spec-card], section") || scopeEl;
        const body = card.querySelector(`[data-collapse-body="${key}"]`);
        if (body) body.classList.toggle("hidden", !open);
      }
    }
    syncPanelPill(pillRoot, key, open);
  }

  function wirePanelToggles(scopeEl, pillScopeEl) {
    if (!scopeEl) return;
    const pillRoot = pillScopeEl || scopeEl;

    for (const det of scopeEl.querySelectorAll("details[data-panel-key]")) {
      det.addEventListener("toggle", () => {
        const key = det.getAttribute("data-panel-key");
        state.panelOpen[key] = det.open;
        syncPanelPill(pillRoot, key, det.open);
      });
    }

    for (const btn of scopeEl.querySelectorAll("[data-collapse-toggle]")) {
      btn.addEventListener("click", () => {
        const key = btn.getAttribute("data-collapse-toggle");
        const nextOpen = btn.getAttribute("aria-expanded") !== "true";
        btn.setAttribute("aria-expanded", nextOpen ? "true" : "false");
        const card = btn.closest("[data-panel-key], [data-spec-card], section") || scopeEl;
        const body = card.querySelector(`[data-collapse-body="${key}"]`);
        if (body) body.classList.toggle("hidden", !nextOpen);

        if (btn.hasAttribute("data-spec-collapse")) {
          state.spectrumSections[key] = nextOpen;
          const specPill = pillRoot.querySelector(`[data-spec-toggle="${key}"]`);
          if (specPill) {
            specPill.classList.toggle("bg-[var(--primary)]", nextOpen);
            specPill.classList.toggle("text-[var(--primary-foreground)]", nextOpen);
            specPill.classList.toggle("border-[var(--primary)]", nextOpen);
            specPill.classList.toggle("bg-[var(--secondary)]", !nextOpen);
            specPill.classList.toggle("text-[var(--muted-foreground)]", !nextOpen);
            specPill.classList.toggle("border-[var(--border)]", !nextOpen);
            specPill.textContent = `${nextOpen ? "✓" : "+"} ${specPill.textContent.slice(2)}`;
          }
        } else if (key === "audit_main") {
          state.auditSectionOpen = nextOpen;
        } else if (key === "raw_main") {
          state.rawSectionOpen = nextOpen;
        } else {
          state.panelOpen[key] = nextOpen;
          syncPanelPill(pillRoot, key, nextOpen);
        }
      });
    }

    for (const pill of scopeEl.querySelectorAll("[data-panel-pill]")) {
      pill.addEventListener("click", () => {
        const key = pill.getAttribute("data-panel-pill");
        const nextOpen = !isPanelOpen(key, true);
        setCollapsibleState(scopeEl, pillRoot, key, nextOpen, (v) => { state.panelOpen[key] = v; });
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Page 1: Fleet Summary (Multi-System Executive Home)
  // ---------------------------------------------------------------------------
  function renderFleetPage(root) {
    if (!state.datasets.length) {
      root.innerHTML = renderEmptyState();
      return;
    }

    const fleet = computeFleetSummary(state.datasets);
    const totalRuns = state.datasets.length;
    const totalWarn = fleet.reduce((a, v) => a + v.totalWarnings, 0);

    let html = `
      <details data-panel-key="fleet_kpis" ${isPanelOpen("fleet_kpis", true) ? "open" : ""} class="audit-accordion bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-3">
        <summary class="flex flex-wrap items-center justify-between gap-2 select-none">
          <div class="flex items-center gap-2">
            <span class="audit-chevron text-xs text-[var(--muted-foreground)]">▸</span>
            <h2 class="text-sm font-semibold">Fleet Overview KPIs</h2>
          </div>
          <span class="text-xs text-[var(--muted-foreground)] tabular-nums">${fleet.length} systems · ${totalRuns} reports · ${totalWarn ? `${totalWarn} notice(s)` : "All Clean"}</span>
        </summary>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-2 border-t border-[var(--card-border)]">
          <div class="bg-[var(--secondary)] border border-[var(--card-border)] rounded-lg p-3">
            <div class="text-xs text-[var(--muted-foreground)]">Machines Profiled</div>
            <div class="text-lg font-semibold mt-1 tabular-nums">${fleet.length} systems</div>
            <div class="text-xs text-[var(--muted-foreground)] mt-0.5">${esc(fleet.map((f) => f.hostname).join(" · "))}</div>
          </div>
          <div class="bg-[var(--secondary)] border border-[var(--card-border)] rounded-lg p-3">
            <div class="text-xs text-[var(--muted-foreground)]">Loaded Datasets</div>
            <div class="text-lg font-semibold mt-1 tabular-nums">${totalRuns} reports</div>
            <div class="text-xs text-[var(--muted-foreground)] mt-0.5">${fleet.reduce((a, v) => a + v.cpuSweeps.length, 0)} CPU · ${fleet.reduce((a, v) => a + v.gpuSweeps.length, 0)} GPU · ${fleet.reduce((a, v) => a + v.abRuns.length, 0)} A/B</div>
          </div>
          <div class="bg-[var(--secondary)] border border-[var(--card-border)] rounded-lg p-3">
            <div class="text-xs text-[var(--muted-foreground)]">Power Sensor Architecture ${termBadge("ppt")}</div>
            <div class="text-lg font-semibold mt-1 tabular-nums">${fleet.filter((f) => f.isSoc).length} APU · ${fleet.filter((f) => !f.isSoc).length} dGPU</div>
            <div class="text-xs text-[var(--muted-foreground)] mt-0.5">Auto-reconciled per hostname</div>
          </div>
          <div class="bg-[var(--secondary)] border border-[var(--card-border)] rounded-lg p-3">
            <div class="text-xs text-[var(--muted-foreground)]">Telemetry Health</div>
            <div class="text-lg font-semibold mt-1 ${totalWarn ? "text-[var(--warning)]" : "text-[var(--success)]"}">${totalWarn ? `${totalWarn} notice(s)` : "All Clean"}</div>
            <div class="text-xs text-[var(--muted-foreground)] mt-0.5">Use Compare &amp; Diagnostics for details</div>
          </div>
        </div>
      </details>

      <details data-panel-key="fleet_hosts" ${isPanelOpen("fleet_hosts", true) ? "open" : ""} class="audit-accordion bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-3">
        <summary class="flex flex-wrap items-center justify-between gap-2 select-none">
          <div class="flex items-center gap-2">
            <span class="audit-chevron text-xs text-[var(--muted-foreground)]">▸</span>
            <h2 class="text-sm font-semibold">Per-Machine Tuning Verdicts (${fleet.length} systems)</h2>
          </div>
          <span class="text-xs text-[var(--muted-foreground)]">Click to expand/collapse host cards</span>
        </summary>
        <div class="grid grid-cols-1 xl:grid-cols-3 gap-4 pt-2 border-t border-[var(--card-border)]">
          ${fleet.map((v) => {
            const stSweet = v.stAnalysis ? v.stAnalysis.sweet : null;
            const mtSweet = v.mtAnalysis ? v.mtAnalysis.sweet : null;
            const gpuRes = v.gpuAnalysis;
            const hasDualPower = Boolean(v.latestCpuBat && v.latestCpuAc);
            return `<article class="bg-[var(--secondary)]/50 border border-[var(--border)] rounded-xl p-4 flex flex-col justify-between gap-3">
              <div class="space-y-3">
                <div class="flex items-start justify-between gap-2">
                  <div>
                    <div class="flex items-center gap-2">
                      <h3 class="text-base font-semibold text-[var(--foreground)]">${esc(v.hostname)}</h3>
                      <span class="text-xs px-2 py-0.5 rounded-full bg-[var(--card)] border border-[var(--card-border)] text-[var(--muted-foreground)]">${v.isSoc ? "APU SoC" : "dGPU Additive"}</span>
                    </div>
                    <div class="text-xs text-[var(--muted-foreground)] mt-0.5 tabular-nums">
                      ${v.cpuCount ? `${v.cpuCount} threads` : "AMD system"} · ${v.datasets.length} run(s)
                      ${isNum(v.stabilityPct) ? ` · Run drift ${v.stabilityPct.toFixed(1)}%` : ""}
                    </div>
                  </div>
                  <span class="text-xs px-2 py-0.5 rounded-full ${v.totalWarnings ? "bg-[var(--card)] text-[var(--warning)]" : "bg-[var(--card)] text-[var(--success)]"} border border-[var(--card-border)]">
                    ${v.totalWarnings ? `${v.totalWarnings} warn` : "Clean"}
                  </span>
                </div>

                <div class="grid grid-cols-2 gap-2 text-xs tabular-nums">
                  <div class="p-2.5 rounded-lg bg-[var(--card)] border border-[var(--card-border)]">
                    <div class="text-[var(--muted-foreground)] flex items-center justify-between gap-1">
                      <span>ST Sweet Spot</span>
                      ${termBadge("edp")}
                    </div>
                    <div class="font-semibold text-sm mt-0.5 text-[var(--foreground)]">${stSweet ? esc(stSweet.g.label) : "n/a"}</div>
                    <div class="text-[var(--muted-foreground)] mt-0.5">
                      ${stSweet ? `${fmt(stSweet.eMed, 1)} J · ${fmt(stSweet.tMed, 2)} s` : "—"}
                      ${isNum(v.stAnalysis && v.stAnalysis.sweetVsRefEnergyPct) ? ` (${fmtDelta(v.stAnalysis.sweetVsRefEnergyPct)})` : ""}
                    </div>
                  </div>
                  <div class="p-2.5 rounded-lg bg-[var(--card)] border border-[var(--card-border)]">
                    <div class="text-[var(--muted-foreground)] flex items-center justify-between gap-1">
                      <span>MT Sweet Spot</span>
                      ${termBadge("tctl")}
                    </div>
                    <div class="font-semibold text-sm mt-0.5 text-[var(--foreground)]">${mtSweet ? esc(mtSweet.g.label) : "n/a"}</div>
                    <div class="text-[var(--muted-foreground)] mt-0.5">
                      ${mtSweet ? `${fmt(mtSweet.eMed, 1)} J · ${fmt(mtSweet.tmaxMed, 1)} °C` : "—"}
                    </div>
                  </div>
                </div>

                ${hasDualPower && v.batStAnalysis && v.acStAnalysis ? `
                  <div class="p-2.5 rounded-lg bg-[var(--accent)] border border-[var(--card-border)] text-xs space-y-0.5">
                    <div class="font-semibold text-[var(--foreground)]">Battery vs AC behavior detected</div>
                    <div class="text-[var(--muted-foreground)]">On <b>BAT</b> (net draw ${termBadge("bat_j")}): best ST is <b>${esc(v.batStAnalysis.sweet.g.label)}</b> (${fmt(v.batStAnalysis.sweet.eMed, 1)} J). On <b>AC</b> (RAPL): <b>${esc(v.acStAnalysis.sweet.g.label)}</b>.</div>
                  </div>
                ` : ""}

                ${gpuRes ? `
                  <div class="p-2.5 rounded-lg bg-[var(--card)] border ${gpuRes.verdictTone === "success" ? "border-[var(--success)]" : (gpuRes.verdictTone === "warning" ? "border-[var(--warning)]" : "border-[var(--card-border)]")} text-xs space-y-0.5">
                    <div class="flex items-center justify-between gap-1 font-semibold text-[var(--foreground)]">
                      <span>GPU DPM Verdict</span>
                      ${termBadge("gpu_dpm")}
                    </div>
                    <div class="text-[var(--muted-foreground)]">${esc(gpuRes.verdictTitle)}</div>
                  </div>
                ` : ""}
              </div>

              <div class="flex flex-wrap gap-1.5 pt-2 border-t border-[var(--card-border)]">
                ${v.primaryCompute ? `<button type="button" data-fleet-action="overview" data-uid="${esc(v.primaryCompute.uid)}" class="fleet-btn text-xs font-medium px-2.5 py-1 rounded-lg bg-[var(--primary)] text-[var(--primary-foreground)] hover:opacity-90">Inspect CPU Run</button>` : ""}
                ${v.cpuSweeps.length ? `<button type="button" data-fleet-action="spectrum" data-host="${esc(v.hostname)}" class="fleet-btn text-xs font-medium px-2.5 py-1 rounded-lg bg-[var(--card)] text-[var(--secondary-foreground)] border border-[var(--border)] hover:border-[var(--primary)]">Spectrum &amp; Tuning →</button>` : ""}
                ${v.latestGpu ? `<button type="button" data-fleet-action="gpu" data-uid="${esc(v.latestGpu.uid)}" class="fleet-btn text-xs font-medium px-2.5 py-1 rounded-lg bg-[var(--card)] text-[var(--secondary-foreground)] border border-[var(--border)]">GPU Sweep</button>` : ""}
                ${v.cpuSweeps.length >= 2 ? `<button type="button" data-fleet-action="compare-host" data-host="${esc(v.hostname)}" class="fleet-btn text-xs font-medium px-2.5 py-1 rounded-lg bg-[var(--card)] text-[var(--secondary-foreground)] border border-[var(--border)]">Compare (${v.cpuSweeps.length})</button>` : ""}
              </div>
            </article>`;
          }).join("")}
        </div>
      </details>

      <section data-panel-key="fleet_chart" class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-2 min-w-0">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2 min-w-0">
            <button type="button" data-collapse-toggle="fleet_chart" aria-expanded="${isPanelOpen("fleet_chart", true)}" class="collapse-trigger inline-flex items-center gap-2 text-left cursor-pointer bg-transparent border-0 p-0 text-[var(--foreground)]">
              <span class="audit-chevron text-xs text-[var(--muted-foreground)]">▸</span>
              <span class="text-sm font-semibold">Cross-Machine Efficiency &amp; Idle Baseline</span>
            </button>
            ${termBadge("work_units", "100k unit norm")}
          </div>
          <span class="text-xs text-[var(--muted-foreground)]">Normalized for fair cross-machine comparison</span>
        </div>
        <div data-collapse-body="fleet_chart" class="${isPanelOpen("fleet_chart", true) ? "" : "hidden"} space-y-2 pt-2 border-t border-[var(--card-border)]">
          <div class="w-full overflow-x-auto">${renderFleetOverviewSvg(fleet)}</div>
          <div class="p-3 rounded-lg bg-[var(--secondary)] border border-[var(--card-border)] text-xs text-[var(--muted-foreground)]">
            <b>How to read Fleet Summary:</b> Each bar shows the winning (Min-EDP) setting from that machine's latest sweep normalized to 100k fixed work units. Click <b>Inspect CPU Run</b> or open <b>☰ Runs</b> in the top bar to browse any historical run.
          </div>
        </div>
      </section>
    `;

    root.innerHTML = html;
    attachTooltips(root);
    attachTermChips(root);
    wirePanelToggles(root);

    for (const btn of root.querySelectorAll(".fleet-btn")) {
      btn.addEventListener("click", () => {
        const act = btn.getAttribute("data-fleet-action");
        if (act === "overview") {
          state.primaryUid = btn.getAttribute("data-uid");
          state.activeTab = "overview";
        } else if (act === "spectrum") {
          state.spectrumHost = btn.getAttribute("data-host");
          state.spectrumPower = "all";
          state.activeTab = "spectrum";
        } else if (act === "gpu") {
          state.primaryUid = btn.getAttribute("data-uid");
          state.activeTab = "gpu";
        } else if (act === "compare-host") {
          const host = btn.getAttribute("data-host");
          state.compareUids.clear();
          state.datasets
            .filter((d) => d.meta.hostname === host && classifyRunKind(d).kind === "cpu-sweep")
            .forEach((d) => state.compareUids.add(d.uid));
          state.compareSubTab = "compare";
          state.compareWorkload = "st";
          state.activeTab = "compare";
        }
        syncHashFromState();
        renderAll();
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Page 2: Single-Run Overview (Expressive Cards + Mini-Bar Table)
  // ---------------------------------------------------------------------------
  function renderOverview(root) {
    const ds = getPrimaryDataset();
    if (!ds) {
      root.innerHTML = renderEmptyState();
      return;
    }
    const kind = classifyRunKind(ds);
    const hasBat = hasBatteryData(ds);
    if (state.overviewBasis === "battery" && !hasBat) state.overviewBasis = "auto";
    const basis = state.overviewBasis === "auto"
      ? (ds.meta.gpu_is_soc ? "rapl" : "total")
      : state.overviewBasis;
    const basisName = basisLabel(ds, basis);

    const stRes = analyzeComputeWorkload(ds, "st", basis);
    const mtRes = analyzeComputeWorkload(ds, "mt", basis);

    function bestPoint(wl, metricFn) {
      const pts = groupPoints(ds, wl).map((g) => ({
        g,
        val: median(g.runs.map(metricFn))
      })).filter((x) => isNum(x.val));
      if (!pts.length) return null;
      pts.sort((a, b) => a.val - b.val);
      return pts[0];
    }

    const bestSt = bestPoint("st", (r) => getEnergyRaw(r, basis));
    const bestMt = bestPoint("mt", (r) => getEnergyRaw(r, basis));
    const bestBurst = bestPoint("burst", (r) => r.p95);
    const bestIdle = bestPoint("idle", (r) => getPowerRaw(r, basis));
    const warnCount = ds.anomalies.filter((a) => a.severity === "warning").length;

    const uniquePointCount = new Set(ds.runs.map((r) => r.pointKey)).size;
    let narrative = `<b>${esc(ds.meta.hostname)}</b> (${esc(shortDate(ds.meta.timestamp))}, <b>${esc(kind.label)}</b> on <b>${esc(ds.powerSrc)}</b>) tested <b>${uniquePointCount || "?"}</b> operating point(s). `;
    if (kind.kind === "gpu-sweep") {
      const gAna = analyzeGpuSweepDataset(ds);
      narrative += gAna ? esc(gAna.verdictTitle) + "." : "Measured idle and burst response across AMDGPU DPM levels.";
    } else if (stRes && mtRes) {
      narrative += `For single-thread tasks, <b>${esc(stRes.sweet.g.label)}</b> minimizes EDP at <b>${fmt(stRes.sweet.eMed, 1)} J</b>` +
        (isNum(stRes.sweetVsRefEnergyPct) ? ` (${fmtDelta(stRes.sweetVsRefEnergyPct)} vs ${esc(stRes.refPoint.g.label)})` : "") +
        `; for multi-thread loads, <b>${esc(mtRes.sweet.g.label)}</b> achieves <b>${fmt(mtRes.sweet.eMed, 1)} J</b> at <b>${fmt(mtRes.sweet.tmaxMed, 1)} °C</b>.`;
    } else {
      narrative += `${ds.meta.gpu_is_soc_reason || ""}`;
    }

    let html = `
      <section class="p-3.5 rounded-xl bg-[var(--accent)] border border-[var(--primary)]/40 flex flex-wrap items-center justify-between gap-3">
        <div class="text-xs text-[var(--foreground)] leading-relaxed">${narrative}</div>
        ${kind.kind === "gpu-sweep" ? `<button type="button" id="ov-jump-gpu" class="text-xs font-medium px-3 py-1.5 rounded-lg bg-[var(--primary)] text-[var(--primary-foreground)] shrink-0">Open GPU &amp; Idle View</button>` : `<button type="button" id="ov-jump-curves" class="text-xs font-medium px-3 py-1.5 rounded-lg bg-[var(--primary)] text-[var(--primary-foreground)] shrink-0">Inspect Pareto Curves</button>`}
      </section>

      <details data-panel-key="ov_kpis" ${isPanelOpen("ov_kpis", true) ? "open" : ""} class="audit-accordion bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-3">
        <summary class="flex flex-wrap items-center justify-between gap-2 select-none">
          <div class="flex items-center gap-2">
            <span class="audit-chevron text-xs text-[var(--muted-foreground)]">▸</span>
            <h2 class="text-sm font-semibold">Run Summary KPIs</h2>
          </div>
          <span class="text-xs text-[var(--muted-foreground)] tabular-nums">${esc(ds.meta.hostname)} · ${esc(ds.powerSrc)} · ${warnCount ? `${warnCount} warn` : "Clean"}</span>
        </summary>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 pt-2 border-t border-[var(--card-border)]">
          <div class="bg-[var(--secondary)] border border-[var(--card-border)] rounded-lg p-3">
            <div class="flex items-center justify-between gap-1 text-xs text-[var(--muted-foreground)]">
              <span>Best ST (${esc(basisName)})</span>
              ${termBadge("rapl")}
            </div>
            <div class="text-lg font-semibold mt-1 tabular-nums">${bestSt ? `${fmt(bestSt.val, 1)} J` : "n/a"}</div>
            <div class="text-xs text-[var(--success)] mt-0.5">${bestSt ? esc(bestSt.g.label) : "idle/burst only"}</div>
          </div>
          <div class="bg-[var(--secondary)] border border-[var(--card-border)] rounded-lg p-3">
            <div class="flex items-center justify-between gap-1 text-xs text-[var(--muted-foreground)]">
              <span>Best MT (${esc(basisName)})</span>
              ${termBadge("tctl")}
            </div>
            <div class="text-lg font-semibold mt-1 tabular-nums">${bestMt ? `${fmt(bestMt.val, 1)} J` : "n/a"}</div>
            <div class="text-xs text-[var(--success)] mt-0.5">${bestMt ? esc(bestMt.g.label) : "idle/burst only"}</div>
          </div>
          <div class="bg-[var(--secondary)] border border-[var(--card-border)] rounded-lg p-3">
            <div class="flex items-center justify-between gap-1 text-xs text-[var(--muted-foreground)]">
              <span>Lowest Burst p95</span>
              ${termBadge("p95")}
            </div>
            <div class="text-lg font-semibold mt-1 tabular-nums">${bestBurst ? `${fmt(bestBurst.val, 1)} ms` : "n/a"}</div>
            <div class="text-xs text-[var(--primary)] mt-0.5">${bestBurst ? esc(bestBurst.g.label) : "—"}</div>
          </div>
          <div class="bg-[var(--secondary)] border border-[var(--card-border)] rounded-lg p-3">
            <div class="flex items-center justify-between gap-1 text-xs text-[var(--muted-foreground)]">
              <span>Lowest Idle (${esc(basisName)})</span>
              ${termBadge("ppt")}
            </div>
            <div class="text-lg font-semibold mt-1 tabular-nums">${bestIdle ? `${fmt(bestIdle.val, 2)} W` : "n/a"}</div>
            <div class="text-xs text-[var(--muted-foreground)] mt-0.5">${bestIdle ? esc(bestIdle.g.label) : "—"}</div>
          </div>
          <div class="bg-[var(--secondary)] border border-[var(--card-border)] rounded-lg p-3">
            <div class="flex items-center justify-between gap-1 text-xs text-[var(--muted-foreground)]">
              <span>Quality &amp; Calibration</span>
              ${termBadge("work_units")}
            </div>
            <div class="text-lg font-semibold mt-1 ${warnCount ? "text-[var(--warning)]" : "text-[var(--success)]"}">${warnCount ? `${warnCount} warning(s)` : "Clean"}</div>
            <div class="text-xs text-[var(--muted-foreground)] mt-0.5 tabular-nums">${ds.cal.work_units ? `${ds.cal.work_units}u` : "uncal"} · ${esc(ds.powerSrc)} · ${ds.meta.gpu_is_soc ? "APU SoC" : "dGPU"}</div>
          </div>
        </div>
      </details>
    `;

    const insights = computeInsights(ds);
    if (insights.length) {
      const insightsOpen = isPanelOpen("ov_insights", true);
      html += `<section data-panel-key="ov_insights" class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-2.5 min-w-0">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2 min-w-0">
            <button type="button" data-collapse-toggle="ov_insights" aria-expanded="${insightsOpen}" class="collapse-trigger inline-flex items-center gap-2 text-left cursor-pointer bg-transparent border-0 p-0 text-[var(--foreground)]">
              <span class="audit-chevron text-xs text-[var(--muted-foreground)]">▸</span>
              <span class="text-sm font-semibold text-[var(--foreground)]">Hardware Physics &amp; Tuning Insights</span>
            </button>
            ${termBadge("race_to_idle", "Why this happens")}
          </div>
          <span class="text-xs text-[var(--muted-foreground)]">${esc(ds.meta.gpu_is_soc_reason || "")}</span>
        </div>
        <div data-collapse-body="ov_insights" class="${insightsOpen ? "" : "hidden"} grid grid-cols-1 md:grid-cols-2 gap-2.5 pt-2 border-t border-[var(--card-border)]">
          ${insights.map((ins) => {
            const borderCls = ins.tone === "warning" ? "border-[var(--warning)]" : (ins.tone === "success" ? "border-[var(--success)]" : "border-[var(--card-border)]");
            return `<div class="p-3 rounded-lg bg-[var(--secondary)] border ${borderCls}">
              <div class="text-xs font-semibold text-[var(--foreground)]">${esc(ins.title)}</div>
              <div class="text-xs text-[var(--muted-foreground)] mt-1">${esc(ins.body)}</div>
            </div>`;
          }).join("")}
        </div>
      </section>`;
    }

    const ovTableOpen = isPanelOpen("ov_table", true);
    html += `<section data-panel-key="ov_table" class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-3 min-w-0">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <button type="button" data-collapse-toggle="ov_table" aria-expanded="${ovTableOpen}" class="collapse-trigger inline-flex items-center gap-2 text-left cursor-pointer bg-transparent border-0 p-0 text-[var(--foreground)]">
          <span class="audit-chevron text-xs text-[var(--muted-foreground)]">▸</span>
          <span class="text-sm font-semibold text-[var(--foreground)]">${ds.meta.mode === "ab" ? "A/B Matrix: PPD Only (OFF) vs Tuner (ON)" : "Operating Points Breakdown"}</span>
        </button>
        <div class="flex flex-wrap items-center gap-3 min-w-0 max-w-full">
          <label class="text-xs text-[var(--muted-foreground)] flex items-center gap-1.5 min-w-0 max-w-full">
            Energy Basis
            <select id="ctrl-ov-basis" class="text-xs bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] rounded-lg px-2 py-1 max-w-full min-w-0">
              <option value="auto" ${state.overviewBasis === "auto" ? "selected" : ""}>Auto (${ds.meta.gpu_is_soc ? "SoC RAPL" : "Total CPU+GPU"})</option>
              <option value="rapl" ${state.overviewBasis === "rapl" ? "selected" : ""}>RAPL CPU Only</option>
              <option value="total" ${state.overviewBasis === "total" ? "selected" : ""}>Total CPU+GPU</option>
              ${hasBat ? `<option value="battery" ${state.overviewBasis === "battery" ? "selected" : ""}>Battery (Measured Net)</option>` : ""}
            </select>
          </label>
          <span class="text-xs text-[var(--muted-foreground)]">Medians [min–max]</span>
        </div>
      </div>
      <div data-collapse-body="ov_table" class="${ovTableOpen ? "" : "hidden"} table-scroll pt-2 border-t border-[var(--card-border)]">`;

    if (ds.meta.mode === "ab") {
      const profiles = Array.from(new Set(ds.runs.map((r) => r.profile)));
      html += `<table class="data-table w-full text-xs text-left border-collapse tabular-nums">
        <thead>
          <tr class="border-b border-[var(--border)] text-[var(--muted-foreground)]">
            <th class="py-2 pr-3">Profile</th>
            <th class="py-2 pr-3">Workload</th>
            <th class="py-2 pr-3">OFF (${esc(basisName)})</th>
            <th class="py-2 pr-3">ON (${esc(basisName)})</th>
            <th class="py-2 pr-3">Δ Energy / W</th>
            <th class="py-2 pr-3">OFF Perf</th>
            <th class="py-2 pr-3">ON Perf</th>
            <th class="py-2 pr-3">Δ Time / p95</th>
            <th class="py-2">Tmax OFF → ON</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-[var(--card-border)]">`;

      for (const prof of profiles) {
        for (const wl of WORKLOADS) {
          const offRuns = ds.runs.filter((r) => r.profile === prof && r.condition === "off" && r.workload === wl);
          const onRuns = ds.runs.filter((r) => r.profile === prof && r.condition === "on" && r.workload === wl);
          if (!offRuns.length && !onRuns.length) continue;

          const eAcc = wl === "idle" ? (r) => getPowerRaw(r, basis) : (r) => getEnergyRaw(r, basis);
          const eUnit = wl === "idle" ? "W" : "J";
          const eDec = wl === "idle" ? 2 : 1;
          const sOffE = stats(offRuns.map(eAcc)), sOnE = stats(onRuns.map(eAcc));
          const dE = (sOffE && sOnE && sOffE.median) ? ((sOnE.median - sOffE.median) / sOffE.median) * 100 : null;

          const pAcc = wl === "burst" ? (r) => r.p95 : (wl === "idle" ? () => null : (r) => r.dur_s);
          const pUnit = wl === "burst" ? "ms" : "s";
          const sOffP = stats(offRuns.map(pAcc)), sOnP = stats(onRuns.map(pAcc));
          const dP = (sOffP && sOnP && sOffP.median) ? ((sOnP.median - sOffP.median) / sOffP.median) * 100 : null;

          const tOff = median(offRuns.map((r) => r.tmax)), tOn = median(onRuns.map((r) => r.tmax));
          const eCls = !isNum(dE) ? "text-[var(--muted-foreground)]" : (Math.abs(dE) < 3 ? "text-[var(--muted-foreground)]" : (dE < 0 ? "text-[var(--success)] font-semibold" : "text-[var(--error)] font-semibold"));
          const pCls = !isNum(dP) ? "text-[var(--muted-foreground)]" : (Math.abs(dP) < 3 ? "text-[var(--muted-foreground)]" : (dP < 0 ? "text-[var(--success)] font-semibold" : "text-[var(--warning)] font-semibold"));

          html += `<tr>
            <td class="py-2 pr-3 font-medium">${esc(PROFILE_LABELS[prof] || prof)}</td>
            <td class="py-2 pr-3 uppercase">${esc(wl)}</td>
            <td class="py-2 pr-3">${sOffE ? `${fmt(sOffE.median, eDec)} ${eUnit} <span class="text-[var(--muted-foreground)]">[${fmt(sOffE.min, eDec)}–${fmt(sOffE.max, eDec)}]</span>` : "n/a"}</td>
            <td class="py-2 pr-3">${sOnE ? `${fmt(sOnE.median, eDec)} ${eUnit} <span class="text-[var(--muted-foreground)]">[${fmt(sOnE.min, eDec)}–${fmt(sOnE.max, eDec)}]</span>` : "n/a"}</td>
            <td class="py-2 pr-3 ${eCls}">${fmtDelta(dE)}</td>
            <td class="py-2 pr-3">${sOffP ? `${fmt(sOffP.median, 2)} ${pUnit}` : "—"}</td>
            <td class="py-2 pr-3">${sOnP ? `${fmt(sOnP.median, 2)} ${pUnit}` : "—"}</td>
            <td class="py-2 pr-3 ${pCls}">${sOffP && sOnP ? fmtDelta(dP) : "—"}</td>
            <td class="py-2">${isNum(tOff) || isNum(tOn) ? `${fmt(tOff, 1)} → ${fmt(tOn, 1)} °C` : "n/a"}</td>
          </tr>`;
        }
      }
      html += `</tbody></table>`;
    } else {
      html += `<table class="data-table w-full text-xs text-left border-collapse tabular-nums">
        <thead>
          <tr class="border-b border-[var(--border)] text-[var(--muted-foreground)]">
            <th class="py-2 pr-3">Workload</th>
            <th class="py-2 pr-3">Point</th>
            <th class="py-2 pr-3">Cap / Boost / EPP / GPU</th>
            <th class="py-2 pr-3 min-w-[140px]">${esc(basisName)} (vs min)</th>
            <th class="py-2 pr-3">AMDGPU W</th>
            ${hasBat ? '<th class="py-2 pr-3">Battery</th>' : ""}
            <th class="py-2 pr-3">Perf (s / p95 ms)</th>
            <th class="py-2 pr-3">Peak MHz</th>
            <th class="py-2">Tmax °C</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-[var(--card-border)]">`;
      for (const wl of WORKLOADS) {
        const pts = groupPoints(ds, wl);
        if (!pts.length) continue;
        const rows = pts.map((g) => {
          const eVal = wl === "idle" ? median(g.runs.map((r) => getPowerRaw(r, basis))) : median(g.runs.map((r) => getEnergyRaw(r, basis)));
          const gVal = median(g.runs.map((r) => r.gpu_w));
          const bVal = wl === "idle" ? median(g.runs.map((r) => r.bat_w)) : median(g.runs.map((r) => r.bat_j));
          const pVal = wl === "burst" ? median(g.runs.map((r) => r.p95)) : median(g.runs.map((r) => r.dur_s));
          const fVal = median(g.runs.map((r) => wl === "mt" ? r.fmean : r.fpeak));
          const tVal = median(g.runs.map((r) => r.tmax));
          const edp = (isNum(eVal) && isNum(pVal) && wl !== "idle") ? eVal * pVal : null;
          return { g, eVal, gVal, bVal, pVal, fVal, tVal, edp };
        });
        const maxE = Math.max(0.001, ...rows.map((r) => r.eVal || 0));
        const minE = Math.min(...rows.map((r) => isNum(r.eVal) ? r.eVal : Infinity));
        const minEdp = Math.min(...rows.map((r) => isNum(r.edp) ? r.edp : Infinity));

        for (const r of rows) {
          const isBestE = isNum(r.eVal) && Math.abs(r.eVal - minE) < 1e-6;
          const isSweet = isNum(r.edp) && Math.abs(r.edp - minEdp) < 1e-6;
          const pctW = isNum(r.eVal) ? Math.max(4, Math.min(100, (r.eVal / maxE) * 100)) : 0;
          const badges = [
            isSweet ? `<span class="text-xs px-1.5 py-0.5 rounded bg-[var(--accent)] text-[var(--primary)] border border-[var(--primary)]/40">Sweet Spot</span>` : "",
            isBestE && !isSweet ? `<span class="text-xs px-1.5 py-0.5 rounded bg-[var(--secondary)] text-[var(--success)] border border-[var(--success)]/40">Lowest E</span>` : ""
          ].filter(Boolean).join(" ");

          html += `<tr>
            <td class="py-2 pr-3 uppercase font-medium">${esc(wl)}</td>
            <td class="py-2 pr-3 font-medium">${esc(r.g.label)} ${badges}</td>
            <td class="py-2 pr-3 text-[var(--muted-foreground)]">${r.g.cap_mhz || "?"}M · B=${r.g.boost ?? "?"} · ${esc(r.g.epp || "?")} · ${esc(r.g.gpu_dpm || "?")}</td>
            <td class="py-2 pr-3">
              <div class="flex items-center justify-between gap-2">
                <span>${isNum(r.eVal) ? `${fmt(r.eVal, wl === "idle" ? 2 : 1)} ${wl === "idle" ? "W" : "J"}` : "n/a"}</span>
                ${isNum(r.eVal) && minE > 0 && minE < Infinity && !isBestE ? `<span class="text-[var(--muted-foreground)]">+${(((r.eVal - minE) / minE) * 100).toFixed(0)}%</span>` : ""}
              </div>
              ${isNum(r.eVal) ? `<div class="mini-bar-track mt-1"><div class="mini-bar-fill" style="width:${pctW.toFixed(1)}%;background:${isBestE ? "var(--success)" : "var(--chart-1)"}"></div></div>` : ""}
            </td>
            <td class="py-2 pr-3">${isNum(r.gVal) ? `${fmt(r.gVal, 2)} W` : "n/a"}</td>
            ${hasBat ? `<td class="py-2 pr-3">${isNum(r.bVal) ? `${fmt(r.bVal, wl === "idle" ? 2 : 1)} ${wl === "idle" ? "W" : "J"}` : "n/a"}</td>` : ""}
            <td class="py-2 pr-3">${wl === "idle" ? "—" : `${fmt(r.pVal, 2)} ${wl === "burst" ? "ms" : "s"}`}</td>
            <td class="py-2 pr-3">${isNum(r.fVal) ? `${Math.round(r.fVal)} MHz` : "n/a"}</td>
            <td class="py-2">${isNum(r.tVal) ? `${fmt(r.tVal, 1)} °C` : "n/a"}</td>
          </tr>`;
        }
      }
      html += `</tbody></table>`;
    }

    html += `</div></section>`;
    root.innerHTML = html;
    attachTermChips(root);
    wirePanelToggles(root);

    const jumpGpu = document.getElementById("ov-jump-gpu");
    if (jumpGpu) jumpGpu.addEventListener("click", () => { state.activeTab = "gpu"; syncHashFromState(); renderAll(); });
    const jumpCurves = document.getElementById("ov-jump-curves");
    if (jumpCurves) jumpCurves.addEventListener("click", () => { state.activeTab = "curves"; syncHashFromState(); renderAll(); });

    const ovBasis = document.getElementById("ctrl-ov-basis");
    if (ovBasis) {
      ovBasis.addEventListener("change", (e) => { state.overviewBasis = e.target.value; renderCurrentTab(); });
    }
  }

  // ---------------------------------------------------------------------------
  // Page 3: Efficiency & Pareto Curves
  // ---------------------------------------------------------------------------
  function renderCurves(root) {
    const primary = getPrimaryDataset();
    if (!primary) {
      root.innerHTML = renderEmptyState();
      return;
    }

    const kind = classifyRunKind(primary);
    if (kind.kind === "gpu-sweep" && (state.curvesWorkload === "st" || state.curvesWorkload === "mt") && !state.curvesMultiRun) {
      const siblingCpu = state.datasets
        .filter((d) => d.meta.hostname === primary.meta.hostname && classifyRunKind(d).kind === "cpu-sweep")
        .slice(-1)[0];
      root.innerHTML = `<div class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-6 space-y-3">
        <h2 class="text-base font-semibold">${esc(primary.meta.hostname)} — Selected run is a GPU DPM Sweep (idle &amp; burst only)</h2>
        <p class="text-xs text-[var(--muted-foreground)]">GPU isolation sweeps intentionally skip ST and MT CPU tests so AMDGPU DPM power changes can be isolated cleanly.</p>
        <div class="flex flex-wrap gap-2">
          <button type="button" id="curves-switch-gpu-page" class="text-xs font-medium px-3 py-1.5 rounded-lg bg-[var(--primary)] text-[var(--primary-foreground)]">Open GPU &amp; Idle Analysis</button>
          <button type="button" id="curves-switch-idle" class="text-xs font-medium px-3 py-1.5 rounded-lg bg-[var(--secondary)] text-[var(--secondary-foreground)] border border-[var(--border)]">Plot Burst Latency Here</button>
          ${siblingCpu ? `<button type="button" id="curves-switch-cpu" data-uid="${esc(siblingCpu.uid)}" class="text-xs font-medium px-3 py-1.5 rounded-lg bg-[var(--secondary)] text-[var(--secondary-foreground)] border border-[var(--border)]">Switch to ${esc(siblingCpu.meta.hostname)} CPU Sweep</button>` : ""}
        </div>
      </div>`;
      document.getElementById("curves-switch-gpu-page").addEventListener("click", () => { state.activeTab = "gpu"; syncHashFromState(); renderAll(); });
      document.getElementById("curves-switch-idle").addEventListener("click", () => { state.curvesWorkload = "burst"; renderCurrentTab(); });
      const swCpu = document.getElementById("curves-switch-cpu");
      if (swCpu) swCpu.addEventListener("click", () => { state.primaryUid = swCpu.getAttribute("data-uid"); syncHashFromState(); renderAll(); });
      return;
    }

    const activeList = state.curvesMultiRun
      ? getFilteredDatasets().filter((d) => d.selected)
      : [primary];
    const dsList = activeList.length ? activeList : [primary];
    const diffCals = new Set(dsList.map((d) => `${d.cal.work_units}:${d.cal.burst_units}`)).size > 1;
    const normalized = state.curvesNormalized || (state.curvesMultiRun && diffCals);
    const anyBat = dsList.some(hasBatteryData);
    if (state.curvesBasis === "battery" && !anyBat) state.curvesBasis = "total";

    const isAb = primary.meta.mode === "ab";
    const paretoBundle = renderParetoChartBundle(dsList, state.curvesWorkload, state.curvesBasis, normalized, state.curvesShowReps);
    const capBundle = renderCapCurveBundle(primary, state.curvesWorkload, state.curvesBasis, state.curvesYMetric, normalized, state.curvesShowReps);

    const curvesParetoOpen = isPanelOpen("curves_pareto", true);
    const curvesCapOpen = isPanelOpen("curves_cap", true);
    const curvesEdpOpen = isPanelOpen("curves_edp", true);

    let html = `
      <section class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-3.5 space-y-3 min-w-0 max-w-full">
        <div class="flex flex-wrap items-center justify-between gap-3 min-w-0">
          <div class="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
            <label class="text-xs text-[var(--muted-foreground)] flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
              Workload
              <select id="ctrl-curves-wl" class="text-xs bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] rounded-lg px-2 py-1 max-w-full min-w-0">
                ${WORKLOADS.map((w) => `<option value="${w}" ${state.curvesWorkload === w ? "selected" : ""}>${esc(WORKLOAD_LABELS[w])}</option>`).join("")}
              </select>
            </label>
            <label class="text-xs text-[var(--muted-foreground)] flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
              Energy Basis
              <select id="ctrl-curves-basis" class="text-xs bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] rounded-lg px-2 py-1 max-w-full min-w-0">
                <option value="total" ${state.curvesBasis === "total" ? "selected" : ""}>${primary.meta.gpu_is_soc ? "SoC (RAPL)" : "Total CPU+GPU"}</option>
                <option value="rapl" ${state.curvesBasis === "rapl" ? "selected" : ""}>RAPL CPU Only</option>
                <option value="battery" ${state.curvesBasis === "battery" ? "selected" : ""} ${anyBat ? "" : "disabled"}>Battery ${anyBat ? "" : "(N/A)"}</option>
              </select>
            </label>
            <label class="text-xs text-[var(--muted-foreground)] flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
              Cap Curve Metric
              <select id="ctrl-curves-ymetric" class="text-xs bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] rounded-lg px-2 py-1 max-w-full min-w-0">
                <option value="energy" ${state.curvesYMetric === "energy" ? "selected" : ""}>Energy (J)</option>
                <option value="efficiency" ${state.curvesYMetric === "efficiency" ? "selected" : ""}>Efficiency (units/J)</option>
                <option value="perf" ${state.curvesYMetric === "perf" ? "selected" : ""}>Duration / p95</option>
                <option value="temp" ${state.curvesYMetric === "temp" ? "selected" : ""}>Peak Temp (°C)</option>
                <option value="power" ${state.curvesYMetric === "power" ? "selected" : ""}>Average Power (W)</option>
              </select>
            </label>
          </div>
          <div class="flex flex-wrap items-center gap-3 text-xs min-w-0">
            <label class="inline-flex items-center gap-1.5 cursor-pointer">
              <input id="ctrl-curves-norm" type="checkbox" class="accent-[var(--primary)]" ${normalized ? "checked" : ""} />
              <span>Normalize per 100k units</span>
            </label>
            <label class="inline-flex items-center gap-1.5 cursor-pointer">
              <input id="ctrl-curves-reps" type="checkbox" class="accent-[var(--primary)]" ${state.curvesShowReps ? "checked" : ""} />
              <span>Show individual reps</span>
            </label>
            <label class="inline-flex items-center gap-1.5 cursor-pointer">
              <input id="ctrl-curves-multi" type="checkbox" class="accent-[var(--primary)]" ${state.curvesMultiRun ? "checked" : ""} />
              <span>Overlay checked runs</span>
            </label>
          </div>
        </div>
        <div class="w-full flex flex-wrap items-center gap-1.5 pt-2 border-t border-[var(--card-border)]">
          <span class="text-xs font-semibold text-[var(--muted-foreground)] mr-1">Sections:</span>
          ${renderPanelPill("curves_pareto", "Pareto Frontier")}
          ${renderPanelPill("curves_cap", "Frequency Cap Curve")}
          ${renderPanelPill("curves_edp", "EDP & Thermal")}
        </div>
      </section>
    `;

    if (isAb && !state.curvesMultiRun) {
      html += `<div class="text-xs px-3.5 py-2.5 rounded-lg bg-[var(--secondary)] border border-[var(--card-border)] text-[var(--muted-foreground)]">
        <b class="text-[var(--foreground)]">Methodological note (A/B mode):</b> Between PPD profiles, EPP, CPU boost, and GPU DPM change together. Select a CPU Sweep in the Run Explorer for fixed-EPP scaling curves.
      </div>`;
    }

    html += `
      <div class="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
        <section data-panel-key="curves_pareto" class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-2.5 min-w-0">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2 min-w-0">
              <button type="button" data-collapse-toggle="curves_pareto" aria-expanded="${curvesParetoOpen}" class="collapse-trigger inline-flex items-center gap-2 text-left cursor-pointer bg-transparent border-0 p-0 text-[var(--foreground)]">
                <span class="audit-chevron text-xs text-[var(--muted-foreground)]">▸</span>
                <span class="text-sm font-semibold">${state.curvesWorkload === "idle" ? "Idle Power Breakdown" : "Pareto Frontier (Speed vs Energy)"}</span>
              </button>
              ${termBadge("pareto")}
              ${termBadge("edp")}
            </div>
            <span class="text-xs text-[var(--muted-foreground)]">Click legend items to highlight</span>
          </div>
          <div data-collapse-body="curves_pareto" class="${curvesParetoOpen ? "" : "hidden"} space-y-2.5 pt-2 border-t border-[var(--card-border)]">
            <div id="chart-pareto" class="w-full overflow-x-auto">${paretoBundle.svg}</div>
            ${paretoBundle.legendHtml}
            ${paretoBundle.narrative ? `<div class="p-2.5 rounded-lg bg-[var(--secondary)] text-xs text-[var(--muted-foreground)]">${paretoBundle.narrative}</div>` : ""}
          </div>
        </section>

        <section data-panel-key="curves_cap" class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-2.5 min-w-0">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2 min-w-0">
              <button type="button" data-collapse-toggle="curves_cap" aria-expanded="${curvesCapOpen}" class="collapse-trigger inline-flex items-center gap-2 text-left cursor-pointer bg-transparent border-0 p-0 text-[var(--foreground)]">
                <span class="audit-chevron text-xs text-[var(--muted-foreground)]">▸</span>
                <span class="text-sm font-semibold">Frequency Cap Curve — ${esc(primary.meta.hostname)}</span>
              </button>
              ${termBadge("nonlin")}
              ${termBadge("base")}
            </div>
            <span class="text-xs text-[var(--muted-foreground)]">X = scaling_max_freq (MHz)</span>
          </div>
          <div data-collapse-body="curves_cap" class="${curvesCapOpen ? "" : "hidden"} space-y-2.5 pt-2 border-t border-[var(--card-border)]">
            <div id="chart-cap-curve" class="w-full overflow-x-auto">${capBundle.svg}</div>
            ${capBundle.legendHtml}
            ${capBundle.narrative ? `<div class="p-2.5 rounded-lg bg-[var(--secondary)] text-xs text-[var(--muted-foreground)]">${capBundle.narrative}</div>` : ""}
          </div>
        </section>
      </div>

      <section data-panel-key="curves_edp" class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-2.5 min-w-0">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2 min-w-0">
            <button type="button" data-collapse-toggle="curves_edp" aria-expanded="${curvesEdpOpen}" class="collapse-trigger inline-flex items-center gap-2 text-left cursor-pointer bg-transparent border-0 p-0 text-[var(--foreground)]">
              <span class="audit-chevron text-xs text-[var(--muted-foreground)]">▸</span>
              <span class="text-sm font-semibold">EDP &amp; Thermal Trade-off — ${esc(primary.meta.hostname)} (${esc(state.curvesWorkload.toUpperCase())})</span>
            </button>
            ${termBadge("edp")}
            ${termBadge("tctl")}
          </div>
          <div class="flex flex-wrap items-center gap-3 text-xs text-[var(--muted-foreground)]">
            <span class="text-[var(--success)]">● &lt; 75°C quiet</span>
            <span class="text-[var(--warning)]">● 75–90°C warm</span>
            <span class="text-[var(--error)]">● ≥ 90°C hot</span>
          </div>
        </div>
        <div data-collapse-body="curves_edp" class="${curvesEdpOpen ? "" : "hidden"} pt-2 border-t border-[var(--card-border)]">
          <div id="chart-edp" class="w-full overflow-x-auto">${renderEdpThermalSvg(primary, state.curvesWorkload, state.curvesBasis)}</div>
        </div>
      </section>
    `;

    root.innerHTML = html;
    attachTooltips(root);
    attachTermChips(root);
    wirePanelToggles(root);

    document.getElementById("ctrl-curves-wl").addEventListener("change", (e) => { state.curvesWorkload = e.target.value; renderCurrentTab(); });
    document.getElementById("ctrl-curves-basis").addEventListener("change", (e) => { state.curvesBasis = e.target.value; renderCurrentTab(); });
    document.getElementById("ctrl-curves-ymetric").addEventListener("change", (e) => { state.curvesYMetric = e.target.value; renderCurrentTab(); });
    document.getElementById("ctrl-curves-norm").addEventListener("change", (e) => { state.curvesNormalized = e.target.checked; renderCurrentTab(); });
    document.getElementById("ctrl-curves-reps").addEventListener("change", (e) => { state.curvesShowReps = e.target.checked; renderCurrentTab(); });
    document.getElementById("ctrl-curves-multi").addEventListener("change", (e) => { state.curvesMultiRun = e.target.checked; state.highlightSeries = null; renderCurrentTab(); });
    for (const btn of root.querySelectorAll(".legend-filter-btn[data-legend-series]")) {
      btn.addEventListener("click", () => {
        const sid = btn.getAttribute("data-legend-series");
        state.highlightSeries = state.highlightSeries === sid ? null : sid;
        renderCurrentTab();
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Page 3b: Host Spectrum & Tuning Advisor (A: Stitched, B: Sat/Therm, C: AC/BAT, D: Builder)
  // ---------------------------------------------------------------------------
  function renderSpectrumPage(root) {
    const cpuHosts = Array.from(new Set(
      state.datasets
        .filter((d) => classifyRunKind(d).kind === "cpu-sweep")
        .map((d) => d.meta.hostname)
    )).sort((a, b) => a.localeCompare(b));

    if (!cpuHosts.length) {
      root.innerHTML = `<div class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-8 text-center space-y-2">
        <div class="text-base font-semibold">No CPU sweeps loaded for spectrum analysis</div>
        <div class="text-xs text-[var(--muted-foreground)]">Load one or more <code class="px-1 rounded bg-[var(--secondary)]">*-cpu-sweep.json</code> datasets to stitch full frequency curves and generate tuning configs.</div>
      </div>`;
      return;
    }

    const primary = getPrimaryDataset();
    if (!state.spectrumHost || !cpuHosts.includes(state.spectrumHost)) {
      state.spectrumHost = (primary && cpuHosts.includes(primary.meta.hostname)) ? primary.meta.hostname : cpuHosts[0];
    }
    const host = state.spectrumHost;
    const hostSweeps = state.datasets.filter((d) => d.meta.hostname === host && classifyRunKind(d).kind === "cpu-sweep");
    const powerOpts = Array.from(new Set(hostSweeps.map(powerSourceLabel)));
    if (state.spectrumPower !== "all" && !powerOpts.includes(state.spectrumPower)) {
      state.spectrumPower = "all";
    }

    const acBatHosts = cpuHosts.filter((h) => {
      const hs = state.datasets.filter((d) => d.meta.hostname === h && classifyRunKind(d).kind === "cpu-sweep");
      return hs.some((d) => powerSourceLabel(d) === "AC") && hs.some((d) => powerSourceLabel(d) === "BAT");
    });

    const spec = computeHostSpectrum(state.datasets, host, {
      powerFilter: state.spectrumPower,
      workload: state.spectrumWorkload,
      basis: "rapl",
      anchorMode: state.spectrumAnchor
    });
    const cmp = computeAcBatComparison(state.datasets, host, state.spectrumWorkload);
    const advice = computeTuningAdvice(state.datasets, host, {
      psMaxTemp: state.advisorPsMaxTemp,
      balMaxTemp: state.advisorBalMaxTemp,
      perfMaxTemp: state.advisorPerfMaxTemp,
      objective: state.advisorObjective,
      avoidCliff: state.advisorAvoidCliff
    });

    const hostPills = cpuHosts.map((h) => {
      const active = h === host;
      const cls = active
        ? "bg-[var(--primary)] text-[var(--primary-foreground)] border-[var(--primary)]"
        : "bg-[var(--secondary)] text-[var(--secondary-foreground)] border-[var(--border)] hover:border-[var(--primary)]";
      return `<button type="button" data-spec-host="${esc(h)}" class="text-xs font-medium px-2.5 py-1 rounded-lg border transition ${cls}">${esc(h)}</button>`;
    }).join("");

    const sweepLegendHtml = spec.sweeps.map((s) => `
      <button type="button" data-spec-inspect="${esc(s.uid)}" class="inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-lg bg-[var(--secondary)] border border-[var(--border)] hover:border-[var(--primary)] transition">
        <span class="inline-block w-2.5 h-2.5 rounded-full shrink-0" style="background:${s.color}"></span>
        <span>${esc(s.label)}</span>
        <span class="text-[var(--muted-foreground)]">(${esc(s.powerSrc)} · ${s.count} caps${isNum(s.driftPct) ? `, base ${fmtDelta(s.driftPct)}` : ""})</span>
      </button>
    `).join("");

    function renderAdvisorOutputHtml(adv) {
      const profileCards = [
        { key: "power-saver", title: "🔋 Power Saver", cand: adv.powerSaver, limit: adv.limits.LIMIT_FREQ_POWER_SAVER, boostDis: adv.limits.DISABLE_BOOST_POWER_SAVER, gpu: adv.limits.GPU_PERF_LEVEL_POWER_SAVER, note: `Target <= ${state.advisorPsMaxTemp} °C MT (${adv.psPower})` },
        { key: "balanced", title: "⚖️ Balanced", cand: adv.balanced, limit: adv.limits.LIMIT_FREQ_BALANCED, boostDis: adv.limits.DISABLE_BOOST_BALANCED, gpu: adv.limits.GPU_PERF_LEVEL_BALANCED, note: `Target <= ${state.advisorBalMaxTemp} °C MT (${adv.acPower})` },
        { key: "performance", title: "🚀 Performance", cand: adv.performance, limit: adv.limits.LIMIT_FREQ_PERFORMANCE, boostDis: adv.limits.DISABLE_BOOST_PERFORMANCE, gpu: adv.limits.GPU_PERF_LEVEL_PERFORMANCE, note: `Target <= ${state.advisorPerfMaxTemp} °C MT (${adv.acPower})` }
      ];
      return `
        <div class="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs tabular-nums">
          ${profileCards.map((pc) => `
            <div class="p-3 rounded-lg bg-[var(--secondary)] border border-[var(--border)] space-y-1.5">
              <div class="flex items-center justify-between gap-2">
                <span class="font-semibold text-[var(--foreground)]">${pc.title}</span>
                <span class="px-2 py-0.5 rounded-full bg-[var(--card)] border border-[var(--card-border)]">${pc.cand ? esc(pc.cand.label) : "n/a"}</span>
              </div>
              <div class="text-[var(--muted-foreground)]">${esc(pc.note)}</div>
              <div>Cap: <b>${pc.limit === "none" ? (pc.boostDis === "yes" ? "none (base clock)" : "none (unlocked boost)") : `${Math.round(Number(pc.limit) / 1000)} MHz`}</b> · Boost: <b>${pc.boostDis === "yes" ? "OFF" : "ON"}</b> · GPU: <b>${esc(pc.gpu)}</b></div>
              ${pc.cand ? `
                <div class="text-[var(--muted-foreground)]">
                  ST: ${pc.cand.st ? `${fmt(pc.cand.st.eNorm, 1)} J (${fmt(pc.cand.st.tempMax, 1)} °C)` : "—"} ·
                  MT: ${pc.cand.mt ? `${fmt(pc.cand.mt.eNorm, 1)} J (${fmt(pc.cand.mt.tempMax, 1)} °C)` : "—"}
                </div>
              ` : ""}
            </div>
          `).join("")}
        </div>

        <div class="p-2.5 rounded-lg bg-[var(--secondary)] border border-[var(--card-border)] text-xs text-[var(--muted-foreground)]">
          <b>GPU DPM Rationale:</b> ${esc(adv.gpu.reason)}
          ${adv.cliffAvoidedInfo ? ` · <b>Boost Cliff Avoided:</b> Capping below ${adv.cliffAvoidedInfo.maxCapMhz} MHz saved ${isNum(adv.cliffAvoidedInfo.stCutPct) ? `${adv.cliffAvoidedInfo.stCutPct.toFixed(1)}% ST J` : ""}${isNum(adv.cliffAvoidedInfo.mtCutPct) ? ` / ${adv.cliffAvoidedInfo.mtCutPct.toFixed(1)}% MT J` : ""}.` : ""}
        </div>

        <div class="space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs font-semibold text-[var(--foreground)]">Generated Preset (<code class="px-1 rounded bg-[var(--secondary)]">/etc/power-saver-tuner.conf</code>)</span>
            <div class="flex items-center gap-2">
              <button id="adv-copy-btn" type="button" class="text-xs font-medium px-2.5 py-1 rounded-lg bg-[var(--secondary)] text-[var(--secondary-foreground)] border border-[var(--border)] hover:border-[var(--primary)]">Copy Config</button>
              <button id="adv-dl-btn" type="button" class="text-xs font-medium px-2.5 py-1 rounded-lg bg-[var(--primary)] text-[var(--primary-foreground)] hover:opacity-90">Download .conf</button>
            </div>
          </div>
          <pre id="advisor-conf-preview" class="p-3 rounded-lg bg-[var(--background)] border border-[var(--border)] text-xs overflow-x-auto sidebar-scroll leading-relaxed">${esc(adv.confText)}</pre>
        </div>
      `;
    }

    const specSectionPills = [
      ["a", "A. Spectrum"],
      ["b", "B. Cap & Thermal"],
      ["c", "C. AC vs BAT"],
      ["d", "D. Config Builder"]
    ].map(([k, lbl]) => {
      const shown = state.spectrumSections[k] !== false;
      const cls = shown
        ? "bg-[var(--primary)] text-[var(--primary-foreground)] border-[var(--primary)]"
        : "bg-[var(--secondary)] text-[var(--muted-foreground)] border-[var(--border)] hover:border-[var(--primary)]";
      return `<button type="button" data-spec-toggle="${k}" class="text-xs font-medium px-2.5 py-0.5 rounded-lg border transition ${cls}">${shown ? "✓" : "+"} ${lbl}</button>`;
    }).join("");

    let html = `
      <section class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-3 min-w-0 max-w-full">
        <div class="flex flex-wrap items-center justify-between gap-3 min-w-0">
          <div class="flex flex-wrap items-center gap-2 min-w-0">
            <span class="text-xs font-semibold text-[var(--muted-foreground)]">Host:</span>
            <div class="flex flex-wrap gap-1.5">${hostPills}</div>
          </div>
          <div class="flex flex-wrap items-center gap-2.5 text-xs min-w-0 max-w-full">
            <label class="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
              <span class="text-[var(--muted-foreground)]">Workload</span>
              <select id="spec-wl" class="px-2 py-1 rounded-lg bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] max-w-full min-w-0">
                <option value="st" ${state.spectrumWorkload === "st" ? "selected" : ""}>Single-Thread (ST)</option>
                <option value="mt" ${state.spectrumWorkload === "mt" ? "selected" : ""}>Multi-Thread (MT)</option>
              </select>
            </label>
            <label class="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
              <span class="text-[var(--muted-foreground)]">Metric</span>
              <select id="spec-metric" class="px-2 py-1 rounded-lg bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] max-w-full min-w-0">
                <option value="energy" ${state.spectrumMetric === "energy" ? "selected" : ""}>Normalized Energy (J/100k)</option>
                <option value="edp" ${state.spectrumMetric === "edp" ? "selected" : ""}>Normalized EDP</option>
                <option value="time" ${state.spectrumMetric === "time" ? "selected" : ""}>Normalized Time (s)</option>
                <option value="power" ${state.spectrumMetric === "power" ? "selected" : ""}>Average Power (W)</option>
              </select>
            </label>
            ${powerOpts.length > 1 ? `
              <label class="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
                <span class="text-[var(--muted-foreground)]">Power</span>
                <select id="spec-power" class="px-2 py-1 rounded-lg bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] max-w-full min-w-0">
                  <option value="all" ${state.spectrumPower === "all" ? "selected" : ""}>All (${powerOpts.join(" + ")})</option>
                  ${powerOpts.map((po) => `<option value="${esc(po)}" ${state.spectrumPower === po ? "selected" : ""}>${esc(po)} Only</option>`).join("")}
                </select>
              </label>
            ` : ""}
            <label class="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
              <span class="text-[var(--muted-foreground)]">Stitching</span>
              <select id="spec-anchor" class="px-2 py-1 rounded-lg bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] max-w-full min-w-0">
                <option value="normalized" ${state.spectrumAnchor === "normalized" ? "selected" : ""}>Per-Unit Normalized</option>
                <option value="anchored" ${state.spectrumAnchor === "anchored" ? "selected" : ""}>Base-Anchored (Drift Removed)</option>
              </select>
            </label>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-1.5 pt-2 border-t border-[var(--card-border)]">
          <span class="text-xs font-semibold text-[var(--muted-foreground)] mr-1">Sections:</span>
          ${specSectionPills}
        </div>
      </section>

      <!-- Section A: Full Frequency Spectrum -->
      <details data-spec-card="a" ${state.spectrumSections.a !== false ? "open" : ""} class="audit-accordion bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-3 min-w-0">
        <summary class="flex flex-wrap items-center justify-between gap-2 select-none">
          <div class="flex items-start gap-2 min-w-0">
            <span class="audit-chevron text-xs text-[var(--muted-foreground)] mt-0.5 shrink-0">▸</span>
            <div>
              <h3 class="text-sm font-semibold">A. Full Stitched Frequency Spectrum — ${esc(host)} (${state.spectrumWorkload.toUpperCase()})</h3>
              <p class="text-xs text-[var(--muted-foreground)]">Combines ${spec.sweeps.length} sweep(s) across ${spec.points.length} distinct frequency caps (${spec.points[0]?.cap_mhz || "?"}–${spec.points[spec.points.length - 1]?.cap_mhz || "?"} MHz) · max base drift ${spec.maxAnchorDriftPct.toFixed(1)}%</p>
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-1.5 text-xs tabular-nums">
            ${spec.minEnergyPt ? `<span class="px-2 py-0.5 rounded-full bg-[var(--secondary)] border border-[var(--border)] text-[var(--success)]">Min Energy: <b>${esc(spec.minEnergyPt.label)}</b> (${fmt(spec.minEnergyPt.eNorm, 1)} J)</span>` : ""}
            ${spec.minEdpPt ? `<span class="px-2 py-0.5 rounded-full bg-[var(--secondary)] border border-[var(--border)] text-[var(--foreground)]">★ Min EDP: <b>${esc(spec.minEdpPt.label)}</b></span>` : ""}
            ${spec.voltageCliff ? `<span class="px-2 py-0.5 rounded-full bg-[var(--secondary)] border border-[var(--error)] text-[var(--error)]">Voltage Cliff: ${esc(spec.voltageCliff.fromPt.label)}→${esc(spec.voltageCliff.toPt.label)} (+${spec.voltageCliff.energyJumpPct.toFixed(0)}% J)</span>` : ""}
          </div>
        </summary>
        <div class="space-y-3 pt-2 border-t border-[var(--card-border)]">
          <div class="w-full overflow-x-auto">${renderStitchedSpectrumSvg(spec, state.spectrumMetric)}</div>
          <div class="flex flex-wrap items-center gap-1.5 pt-1">
            <span class="text-xs text-[var(--muted-foreground)] mr-1">Sweeps (click to inspect):</span>
            ${sweepLegendHtml}
          </div>
        </div>
      </details>

      <!-- Section B: Cap Saturation & Thermal Stress -->
      <details data-spec-card="b" ${state.spectrumSections.b !== false ? "open" : ""} class="audit-accordion bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-3 min-w-0">
        <summary class="flex flex-wrap items-center justify-between gap-2 select-none">
          <div class="flex items-start gap-2 min-w-0">
            <span class="audit-chevron text-xs text-[var(--muted-foreground)] mt-0.5 shrink-0">▸</span>
            <div>
              <h3 class="text-sm font-semibold">B. Requested Cap Saturation &amp; Thermal Stress — ${esc(host)} (${state.spectrumWorkload.toUpperCase()})</h3>
              <p class="text-xs text-[var(--muted-foreground)]">Clock realization vs requested cap ceiling, thermal ΔT excursion, and post-run cooldown wait</p>
            </div>
          </div>
          <div class="text-xs flex items-center gap-2 shrink-0">
            <span class="text-[var(--chart-1)]">● Peak Core</span>
            <span class="text-[var(--chart-2)]">● All-Core Mean</span>
          </div>
        </summary>
        <div class="grid grid-cols-1 xl:grid-cols-2 gap-4 pt-2 border-t border-[var(--card-border)] min-w-0">
          <div class="bg-[var(--secondary)]/40 border border-[var(--card-border)] rounded-xl p-3.5 space-y-2 min-w-0">
            <div>
              <h4 class="text-xs font-semibold">B1. Requested Cap vs Effective Clock</h4>
              <p class="text-xs text-[var(--muted-foreground)]">Where PPT / thermal ceilings stop higher caps from raising actual MHz</p>
            </div>
            <div class="w-full overflow-x-auto">${renderCapSaturationSvg(spec)}</div>
          </div>
          <div class="bg-[var(--secondary)]/40 border border-[var(--card-border)] rounded-xl p-3.5 space-y-2 min-w-0">
            <div>
              <h4 class="text-xs font-semibold">B2. Thermal Excursion (ΔT) &amp; Cooldown Recovery</h4>
              <p class="text-xs text-[var(--muted-foreground)]">Start-to-peak temperature swing and cooldown wait across the spectrum</p>
            </div>
            <div class="w-full overflow-x-auto">${renderThermalStressSvg(spec)}</div>
          </div>
        </div>
      </details>

      <!-- Section C: Direct AC vs Battery Comparison -->
      <section data-spec-card="c" class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-3 min-w-0">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <button type="button" data-collapse-toggle="c" data-spec-collapse="1" aria-expanded="${state.spectrumSections.c !== false}" class="collapse-trigger flex items-start gap-2 text-left cursor-pointer bg-transparent border-0 p-0 text-[var(--foreground)] min-w-0">
            <span class="audit-chevron text-xs text-[var(--muted-foreground)] mt-0.5 shrink-0">▸</span>
            <div class="min-w-0">
              <h3 class="text-sm font-semibold">C. Direct AC Mains vs Battery Comparison — ${esc(host)} (${state.spectrumWorkload.toUpperCase()})</h3>
              <p class="text-xs text-[var(--muted-foreground)]">Aligned per frequency cap on normalized RAPL package energy and achieved clock speed</p>
            </div>
          </button>
          ${!cmp.available && acBatHosts.length ? `
            <button type="button" data-spec-host="${esc(acBatHosts[0])}" class="text-xs font-medium px-2.5 py-1 rounded-lg bg-[var(--secondary)] border border-[var(--border)] hover:border-[var(--primary)]">Switch to ${esc(acBatHosts[0])} (has AC + BAT)</button>
          ` : ""}
        </div>
        <div data-collapse-body="c" class="${state.spectrumSections.c !== false ? "" : "hidden"} space-y-3 pt-2 border-t border-[var(--card-border)]">
          ${cmp.available ? `
            <div class="grid grid-cols-1 xl:grid-cols-2 gap-4">
              <div class="w-full overflow-x-auto">${renderAcBatSvg(cmp, "energy")}</div>
              <div class="w-full overflow-x-auto">${renderAcBatSvg(cmp, "freq_temp")}</div>
            </div>
            <details data-panel-key="spec_c_table" ${isPanelOpen("spec_c_table", true) ? "open" : ""} class="audit-accordion rounded-lg border border-[var(--card-border)] bg-[var(--secondary)]/30 p-3 space-y-2">
              <summary class="flex items-center justify-between gap-2 text-xs font-semibold select-none">
                <span class="flex items-center gap-2"><span class="audit-chevron text-[var(--muted-foreground)]">▸</span><span>Detailed AC vs BAT Cap Table (${cmp.paired.length} caps)</span></span>
                <span class="text-[var(--muted-foreground)] font-normal">Show/hide table</span>
              </summary>
              <div class="table-scroll pt-1">
                <table class="data-table w-full text-xs border-collapse tabular-nums">
                  <thead>
                    <tr class="border-b border-[var(--border)] text-[var(--muted-foreground)] text-left">
                      <th class="py-1.5 pr-3">Cap</th>
                      <th class="py-1.5 pr-3">AC Energy</th>
                      <th class="py-1.5 pr-3">BAT Energy</th>
                      <th class="py-1.5 pr-3">Energy Δ</th>
                      <th class="py-1.5 pr-3">AC Peak MHz</th>
                      <th class="py-1.5 pr-3">BAT Peak MHz</th>
                      <th class="py-1.5">Temp Δ</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${cmp.paired.map((row) => `
                      <tr class="border-b border-[var(--card-border)]">
                        <td class="py-1.5 pr-3 font-medium">${esc(row.label)} <span class="text-[var(--muted-foreground)]">(${row.cap_mhz})</span></td>
                        <td class="py-1.5 pr-3">${row.ac ? `${fmt(row.ac.eNorm, 1)} J` : "—"}</td>
                        <td class="py-1.5 pr-3">${row.bat ? `${fmt(row.bat.eNorm, 1)} J` : "—"}</td>
                        <td class="py-1.5 pr-3 ${isNum(row.energyDeltaPct) ? (row.energyDeltaPct <= 0 ? "text-[var(--success)]" : "text-[var(--warning)]") : ""}">${isNum(row.energyDeltaPct) ? fmtDelta(row.energyDeltaPct) : "—"}</td>
                        <td class="py-1.5 pr-3">${row.ac && isNum(row.ac.fPeak) ? `${Math.round(row.ac.fPeak)} MHz` : "—"}</td>
                        <td class="py-1.5 pr-3">${row.bat && isNum(row.bat.fPeak) ? `${Math.round(row.bat.fPeak)} MHz` : "—"}</td>
                        <td class="py-1.5">${isNum(row.tempDeltaC) ? `${row.tempDeltaC >= 0 ? "+" : ""}${row.tempDeltaC.toFixed(1)} °C` : "—"}</td>
                      </tr>
                    `).join("")}
                  </tbody>
                </table>
              </div>
            </details>
          ` : `
            <div class="p-3 rounded-lg bg-[var(--secondary)] border border-[var(--card-border)] text-xs text-[var(--muted-foreground)]">
              <b>${esc(host)}</b> is wall-powered or lacks both AC and BAT CPU sweeps; direct AC vs Battery comparison is available on battery-equipped hosts${acBatHosts.length ? ` (${acBatHosts.map(esc).join(", ")})` : ""}.
            </div>
          `}
        </div>
      </section>

      <!-- Section D: Tuning Advisor & Config Builder -->
      <section data-spec-card="d" class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-4 min-w-0">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <button type="button" data-collapse-toggle="d" data-spec-collapse="1" aria-expanded="${state.spectrumSections.d !== false}" class="collapse-trigger flex items-start gap-2 text-left cursor-pointer bg-transparent border-0 p-0 text-[var(--foreground)] min-w-0">
            <span class="audit-chevron text-xs text-[var(--muted-foreground)] mt-0.5 shrink-0">▸</span>
            <div class="min-w-0">
              <h3 class="text-sm font-semibold">D. Tuning Advisor &amp; <code class="px-1 rounded bg-[var(--secondary)]">/etc/power-saver-tuner.conf</code> Builder</h3>
              <p class="text-xs text-[var(--muted-foreground)]">Interactive preset synthesis from measured ST, MT, and GPU sweeps for <b>${esc(host)}</b></p>
            </div>
          </button>
          <div class="flex flex-wrap items-center gap-2 text-xs min-w-0 max-w-full">
            <label class="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
              <span class="text-[var(--muted-foreground)]">Objective</span>
              <select id="adv-obj" class="px-2 py-1 rounded-lg bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] max-w-full min-w-0">
                <option value="edp" ${state.advisorObjective === "edp" ? "selected" : ""}>Balanced Speed + Energy (Min EDP)</option>
                <option value="energy" ${state.advisorObjective === "energy" ? "selected" : ""}>Strict Energy Min (Min J)</option>
              </select>
            </label>
            <label class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[var(--secondary)] border border-[var(--border)] cursor-pointer">
              <input id="adv-cliff" type="checkbox" ${state.advisorAvoidCliff ? "checked" : ""} />
              <span>Avoid Boost Voltage Cliff</span>
            </label>
          </div>
        </div>

        <div data-collapse-body="d" class="${state.spectrumSections.d !== false ? "" : "hidden"} space-y-4 pt-2 border-t border-[var(--card-border)]">
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <label class="p-2.5 rounded-lg bg-[var(--secondary)] border border-[var(--card-border)] space-y-1">
              <div class="flex justify-between"><span>Power Saver Max MT Temp</span><b id="adv-ps-temp-val" class="tabular-nums">${state.advisorPsMaxTemp} °C</b></div>
              <input id="adv-ps-temp" type="range" min="35" max="75" step="1" value="${state.advisorPsMaxTemp}" class="w-full accent-[var(--primary)] cursor-pointer" />
            </label>
            <label class="p-2.5 rounded-lg bg-[var(--secondary)] border border-[var(--card-border)] space-y-1">
              <div class="flex justify-between"><span>Balanced Max MT Temp</span><b id="adv-bal-temp-val" class="tabular-nums">${state.advisorBalMaxTemp} °C</b></div>
              <input id="adv-bal-temp" type="range" min="40" max="85" step="1" value="${state.advisorBalMaxTemp}" class="w-full accent-[var(--primary)] cursor-pointer" />
            </label>
            <label class="p-2.5 rounded-lg bg-[var(--secondary)] border border-[var(--card-border)] space-y-1">
              <div class="flex justify-between"><span>Performance Max MT Temp</span><b id="adv-perf-temp-val" class="tabular-nums">${state.advisorPerfMaxTemp} °C</b></div>
              <input id="adv-perf-temp" type="range" min="55" max="100" step="1" value="${state.advisorPerfMaxTemp}" class="w-full accent-[var(--primary)] cursor-pointer" />
            </label>
          </div>

          <div id="adv-output-mount" class="space-y-4">
            ${renderAdvisorOutputHtml(advice)}
          </div>
        </div>
      </section>
    `;

    root.innerHTML = html;
    attachTooltips(root);
    attachTermChips(root);
    wirePanelToggles(root);

    let currentAdvice = advice;
    function wireAdvisorButtons(adv) {
      const copyBtn = document.getElementById("adv-copy-btn");
      if (copyBtn) {
        copyBtn.addEventListener("click", () => {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(adv.confText).then(() => {
              copyBtn.textContent = "Copied!";
              setTimeout(() => { copyBtn.textContent = "Copy Config"; }, 1500);
            }).catch(() => {});
          }
        });
      }
      const dlBtn = document.getElementById("adv-dl-btn");
      if (dlBtn) {
        dlBtn.addEventListener("click", () => {
          const blob = new Blob([adv.confText + "\n"], { type: "text/plain;charset=utf-8" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = `${host}.conf`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
        });
      }
    }

    function updateAdvisorOutput() {
      const psVal = document.getElementById("adv-ps-temp-val");
      const balVal = document.getElementById("adv-bal-temp-val");
      const perfVal = document.getElementById("adv-perf-temp-val");
      if (psVal) psVal.textContent = `${state.advisorPsMaxTemp} °C`;
      if (balVal) balVal.textContent = `${state.advisorBalMaxTemp} °C`;
      if (perfVal) perfVal.textContent = `${state.advisorPerfMaxTemp} °C`;

      currentAdvice = computeTuningAdvice(state.datasets, host, {
        psMaxTemp: state.advisorPsMaxTemp,
        balMaxTemp: state.advisorBalMaxTemp,
        perfMaxTemp: state.advisorPerfMaxTemp,
        objective: state.advisorObjective,
        avoidCliff: state.advisorAvoidCliff
      });
      const mount = document.getElementById("adv-output-mount");
      if (mount) {
        mount.innerHTML = renderAdvisorOutputHtml(currentAdvice);
        wireAdvisorButtons(currentAdvice);
      }
    }

    for (const btn of root.querySelectorAll("[data-spec-toggle]")) {
      btn.addEventListener("click", () => {
        const k = btn.getAttribute("data-spec-toggle");
        state.spectrumSections[k] = state.spectrumSections[k] === false;
        renderCurrentTab();
      });
    }
    for (const det of root.querySelectorAll("details[data-spec-card]")) {
      det.addEventListener("toggle", () => {
        const k = det.getAttribute("data-spec-card");
        state.spectrumSections[k] = det.open;
        const pill = root.querySelector(`[data-spec-toggle="${k}"]`);
        if (pill) {
          pill.classList.toggle("bg-[var(--primary)]", det.open);
          pill.classList.toggle("text-[var(--primary-foreground)]", det.open);
          pill.classList.toggle("border-[var(--primary)]", det.open);
          pill.classList.toggle("bg-[var(--secondary)]", !det.open);
          pill.classList.toggle("text-[var(--muted-foreground)]", !det.open);
          pill.classList.toggle("border-[var(--border)]", !det.open);
          pill.textContent = `${det.open ? "✓" : "+"} ${pill.textContent.slice(2)}`;
        }
      });
    }

    for (const btn of root.querySelectorAll("[data-spec-host]")) {
      btn.addEventListener("click", () => {
        state.spectrumHost = btn.getAttribute("data-spec-host");
        state.spectrumPower = "all";
        renderCurrentTab();
      });
    }
    for (const btn of root.querySelectorAll("[data-spec-inspect]")) {
      btn.addEventListener("click", () => {
        state.primaryUid = btn.getAttribute("data-spec-inspect");
        state.activeTab = "overview";
        syncHashFromState();
        renderAll();
      });
    }
    document.getElementById("spec-wl").addEventListener("change", (e) => { state.spectrumWorkload = e.target.value; renderCurrentTab(); });
    document.getElementById("spec-metric").addEventListener("change", (e) => { state.spectrumMetric = e.target.value; renderCurrentTab(); });
    const specPwr = document.getElementById("spec-power");
    if (specPwr) specPwr.addEventListener("change", (e) => { state.spectrumPower = e.target.value; renderCurrentTab(); });
    document.getElementById("spec-anchor").addEventListener("change", (e) => { state.spectrumAnchor = e.target.value; renderCurrentTab(); });

    document.getElementById("adv-obj").addEventListener("change", (e) => { state.advisorObjective = e.target.value; updateAdvisorOutput(); });
    document.getElementById("adv-cliff").addEventListener("change", (e) => { state.advisorAvoidCliff = e.target.checked; updateAdvisorOutput(); });
    document.getElementById("adv-ps-temp").addEventListener("input", (e) => { state.advisorPsMaxTemp = Number(e.target.value); updateAdvisorOutput(); });
    document.getElementById("adv-bal-temp").addEventListener("input", (e) => { state.advisorBalMaxTemp = Number(e.target.value); updateAdvisorOutput(); });
    document.getElementById("adv-perf-temp").addEventListener("input", (e) => { state.advisorPerfMaxTemp = Number(e.target.value); updateAdvisorOutput(); });

    wireAdvisorButtons(currentAdvice);
  }
  // ---------------------------------------------------------------------------
  function renderGpuIdlePage(root) {
    const gpuSweeps = state.datasets.filter((d) => classifyRunKind(d).kind === "gpu-sweep");
    if (!gpuSweeps.length) {
      root.innerHTML = `<div class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-8 text-center space-y-2">
        <div class="text-base font-semibold">No GPU isolation sweeps loaded</div>
        <div class="text-xs text-[var(--muted-foreground)]">Run <code class="px-1 rounded bg-[var(--secondary)]">./run-sweep.sh</code> or drop a <code class="px-1 rounded bg-[var(--secondary)]">*-gpu-sweep.json</code> file onto this page.</div>
      </div>`;
      return;
    }

    const latestByHost = new Map();
    for (const ds of gpuSweeps.slice().sort((a, b) => String(a.meta.timestamp).localeCompare(String(b.meta.timestamp)))) {
      latestByHost.set(ds.meta.hostname, ds);
    }
    const latestList = Array.from(latestByHost.values());
    const analyses = latestList.map(analyzeGpuSweepDataset).filter(Boolean);

    const primary = getPrimaryDataset();
    const focused = classifyRunKind(primary).kind === "gpu-sweep" ? primary : latestList[0];

    let html = `
      <section class="p-3.5 rounded-xl bg-[var(--secondary)] border border-[var(--card-border)] flex flex-wrap items-center justify-between gap-2 text-xs">
        <div class="text-[var(--foreground)]">
          <b>Why dedicated GPU Sweeps matter:</b> Keeping CPU cap fixed at <code>base</code> while alternating <code>gpu_dpm</code> (<b>auto</b> vs <b>low</b>) reveals true GPU idle savings without CPU clock drift.
        </div>
        ${termBadge("gpu_dpm", "DPM auto vs low")}
      </section>

      <details data-panel-key="gpu_cards" ${isPanelOpen("gpu_cards", true) ? "open" : ""} class="audit-accordion bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-3">
        <summary class="flex flex-wrap items-center justify-between gap-2 select-none">
          <div class="flex items-center gap-2">
            <span class="audit-chevron text-xs text-[var(--muted-foreground)]">▸</span>
            <h2 class="text-sm font-semibold">Per-Host GPU DPM Verdicts (${analyses.length} systems)</h2>
          </div>
          <span class="text-xs text-[var(--muted-foreground)]">DPM 'auto' vs forced 'low'</span>
        </summary>
        <div class="grid grid-cols-1 lg:grid-cols-3 gap-4 pt-2 border-t border-[var(--card-border)]">
          ${analyses.map((a) => {
            const d = a.ds;
            const netDelta = isNum(a.idleDeltaTotW) ? a.idleDeltaTotW : a.idleDeltaGpuW;
            const toneBorder = a.verdictTone === "success" ? "border-[var(--success)]" : (a.verdictTone === "warning" ? "border-[var(--warning)]" : "border-[var(--border)]");
            return `<article class="bg-[var(--secondary)]/50 border ${toneBorder} rounded-xl p-4 space-y-3">
              <div class="flex items-start justify-between gap-2">
                <div>
                  <h3 class="text-base font-semibold text-[var(--foreground)]">${esc(d.meta.hostname)}</h3>
                  <div class="text-xs text-[var(--muted-foreground)]">${esc(shortDate(d.meta.timestamp))} · ${esc(d.powerSrc)} · ${d.meta.gpu_is_soc ? "APU SoC PPT" : "Discrete GPU"}</div>
                </div>
                <button type="button" data-gpu-inspect="${esc(d.uid)}" class="gpu-inspect-btn text-xs px-2 py-1 rounded bg-[var(--card)] border border-[var(--border)] hover:border-[var(--primary)]">Raw Run</button>
              </div>

              <div class="p-2.5 rounded-lg bg-[var(--card)] border border-[var(--card-border)] text-xs font-medium text-[var(--foreground)]">${esc(a.verdictTitle)}</div>

              <div class="grid grid-cols-2 gap-2 text-xs tabular-nums">
                <div class="p-2 rounded bg-[var(--card)] border border-[var(--card-border)]">
                  <div class="text-[var(--muted-foreground)]">Idle System Power</div>
                  <div class="mt-0.5 font-semibold">${fmt(a.idleAutoTotW, 2)} → ${fmt(a.idleLowTotW, 2)} W</div>
                  <div class="${isNum(netDelta) && netDelta < -0.5 ? "text-[var(--success)]" : "text-[var(--muted-foreground)]"}">${isNum(netDelta) ? `${netDelta >= 0 ? "+" : ""}${netDelta.toFixed(2)} W delta` : "n/a"}</div>
                </div>
                <div class="p-2 rounded bg-[var(--card)] border border-[var(--card-border)]">
                  <div class="text-[var(--muted-foreground)]">GPU Sensor (PPT)</div>
                  <div class="mt-0.5 font-semibold">${fmt(a.idleAutoGpuW, 2)} → ${fmt(a.idleLowGpuW, 2)} W</div>
                  <div class="text-[var(--muted-foreground)]">${isNum(a.idleDeltaGpuW) ? `${a.idleDeltaGpuW >= 0 ? "+" : ""}${a.idleDeltaGpuW.toFixed(2)} W delta` : "n/a"}</div>
                </div>
                <div class="p-2 rounded bg-[var(--card)] border border-[var(--card-border)]">
                  <div class="text-[var(--muted-foreground)]">Burst p95 Latency</div>
                  <div class="mt-0.5 font-semibold">${fmt(a.burstAutoP95, 1)} → ${fmt(a.burstLowP95, 1)} ms</div>
                  <div class="${isNum(a.burstDeltaP95) && a.burstDeltaP95 > 10 ? "text-[var(--warning)]" : "text-[var(--muted-foreground)]"}">${isNum(a.burstDeltaP95) ? `${a.burstDeltaP95 >= 0 ? "+" : ""}${a.burstDeltaP95.toFixed(1)} ms` : "n/a"}</div>
                </div>
                <div class="p-2 rounded bg-[var(--card)] border border-[var(--card-border)]">
                  <div class="text-[var(--muted-foreground)]">${isNum(a.idleAutoBatW) ? "Measured Battery" : "Burst Energy"}</div>
                  <div class="mt-0.5 font-semibold">${isNum(a.idleAutoBatW) ? `${fmt(a.idleAutoBatW, 2)} → ${fmt(a.idleLowBatW, 2)} W` : `${fmt(a.burstAutoE, 1)} → ${fmt(a.burstLowE, 1)} J`}</div>
                  <div class="text-[var(--muted-foreground)]">${isNum(a.idleDeltaBatW) ? `${a.idleDeltaBatW >= 0 ? "+" : ""}${a.idleDeltaBatW.toFixed(2)} W bat` : (isNum(a.burstDeltaE) ? `${a.burstDeltaE >= 0 ? "+" : ""}${a.burstDeltaE.toFixed(1)} J` : "—")}</div>
                </div>
              </div>
            </article>`;
          }).join("")}
        </div>
      </details>

      <details data-panel-key="gpu_charts" ${isPanelOpen("gpu_charts", true) ? "open" : ""} class="audit-accordion bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-3">
        <summary class="flex flex-wrap items-center justify-between gap-2 select-none">
          <div class="flex items-center gap-2">
            <span class="audit-chevron text-xs text-[var(--muted-foreground)]">▸</span>
            <h2 class="text-sm font-semibold">Idle Power Breakdown &amp; Burst p95 Comparison</h2>
          </div>
          <span class="text-xs text-[var(--muted-foreground)]">${focused.meta.gpu_is_soc ? "APU SoC: PPT mirrors RAPL" : "dGPU: Total = RAPL + AMDGPU"}</span>
        </summary>
        <div class="grid grid-cols-1 xl:grid-cols-2 gap-4 pt-2 border-t border-[var(--card-border)]">
          <section class="bg-[var(--secondary)]/40 border border-[var(--card-border)] rounded-xl p-4 space-y-2 min-w-0">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-2">
                <h3 class="text-sm font-semibold">Idle Power Breakdown</h3>
                <select id="ctrl-gpu-focus" class="text-xs bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] rounded-lg px-2 py-1">
                  ${latestList.map((d) => `<option value="${esc(d.uid)}" ${focused.uid === d.uid ? "selected" : ""}>${esc(d.meta.hostname)} (${esc(shortTime(d.meta.timestamp))})</option>`).join("")}
                </select>
              </div>
            </div>
            <div class="w-full overflow-x-auto">${renderIdlePowerBarsSvg([focused], "total")}</div>
          </section>

          <section class="bg-[var(--secondary)]/40 border border-[var(--card-border)] rounded-xl p-4 space-y-2 min-w-0">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h3 class="text-sm font-semibold">Interactive Burst p95 Impact Across Systems</h3>
              ${termBadge("p95")}
            </div>
            <div class="w-full overflow-x-auto">${renderGpuBurstLatencySvg(analyses)}</div>
          </section>
        </div>
      </details>
    `;

    root.innerHTML = html;
    attachTooltips(root);
    attachTermChips(root);
    wirePanelToggles(root);

    const gFocus = document.getElementById("ctrl-gpu-focus");
    if (gFocus) {
      gFocus.addEventListener("change", (e) => {
        state.primaryUid = e.target.value;
        syncHashFromState();
        renderAll();
      });
    }

    for (const btn of root.querySelectorAll(".gpu-inspect-btn[data-gpu-inspect]")) {
      btn.addEventListener("click", () => {
        state.primaryUid = btn.getAttribute("data-gpu-inspect");
        state.activeTab = "overview";
        syncHashFromState();
        renderAll();
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Page 5: Battery Simulator
  // ---------------------------------------------------------------------------
  function renderBatterySim(root) {
    let ds = getPrimaryDataset();
    if (!ds) {
      root.innerHTML = renderEmptyState();
      return;
    }
    const kind = classifyRunKind(ds);
    if (kind.kind === "gpu-sweep") {
      const batCompute = state.datasets.filter((d) => hasBatteryData(d) && classifyRunKind(d).kind === "cpu-sweep").slice(-1)[0];
      const anyCompute = state.datasets.filter((d) => classifyRunKind(d).kind === "cpu-sweep").slice(-1)[0];
      const fallback = batCompute || anyCompute;
      root.innerHTML = `<div class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-6 space-y-3">
        <h2 class="text-base font-semibold">Battery Simulator requires ST / MT fixed-work duration runs</h2>
        <p class="text-xs text-[var(--muted-foreground)]">The currently selected run (<code>${esc(ds.filename)}</code>) is a GPU sweep without ST/MT fixed-work tasks.</p>
        ${fallback ? `<button type="button" id="bat-switch-btn" data-uid="${esc(fallback.uid)}" class="text-xs font-medium px-3 py-1.5 rounded-lg bg-[var(--primary)] text-[var(--primary-foreground)]">Switch to ${esc(fallback.meta.hostname)} (${esc(fallback.powerSrc)} CPU Sweep)</button>` : ""}
      </div>`;
      const btn = document.getElementById("bat-switch-btn");
      if (btn) {
        btn.addEventListener("click", () => {
          state.primaryUid = btn.getAttribute("data-uid");
          syncHashFromState();
          renderAll();
        });
      }
      return;
    }

    const basis = ds.meta.gpu_is_soc ? "rapl" : "total";
    const wl = state.simWorkload;
    const pts = groupPoints(ds, wl);

    const baseLines = pts.map((g) => {
      const e0 = median(g.runs.map((r) => getEnergyRaw(r, basis)));
      const dur = median(g.runs.map((r) => r.dur_s));
      const batMeasured = median(g.runs.map((r) => r.bat_j));
      const raplVal = median(g.runs.map((r) => r.rapl_j));
      if (!isNum(e0) || !isNum(dur)) return null;
      const impliedPext = (isNum(batMeasured) && isNum(raplVal) && dur > 0) ? (batMeasured - raplVal) / dur : null;
      return { key: g.key, label: g.label, e0, dur, batMeasured, impliedPext };
    }).filter(Boolean);

    const impliedList = baseLines.map((l) => l.impliedPext).filter(isNum);
    const impliedMedPext = impliedList.length ? median(impliedList) : null;

    const crossovers = [];
    for (let i = 0; i < baseLines.length; i++) {
      for (let j = i + 1; j < baseLines.length; j++) {
        const A = baseLines[i], B = baseLines[j];
        const denom = B.dur - A.dur;
        if (Math.abs(denom) > 0.05) {
          const pCross = (A.e0 - B.e0) / denom;
          if (pCross > 0 && pCross <= 20) {
            crossovers.push({ a: A.label, b: B.label, pCross });
          }
        }
      }
    }
    crossovers.sort((a, b) => a.pCross - b.pCross);

    const presets = [
      { label: "0 W (CPU/SoC only)", val: 0 },
      { label: "4 W (Laptop dim display)", val: 4 },
      { label: "8 W (Bright display + Wi-Fi)", val: 8 },
      { label: "15 W (Desktop idle overhead)", val: 15 }
    ];

    function renderSimResultsHtml() {
      const rankedLines = baseLines
        .map((l) => Object.assign({}, l, { eAt: l.e0 + l.dur * state.simPext }))
        .sort((a, b) => a.eAt - b.eAt);
      const bestAtP = rankedLines[0];
      return `
        <details data-panel-key="bat_chart" ${isPanelOpen("bat_chart", true) ? "open" : ""} class="audit-accordion lg:col-span-3 bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-2 min-w-0">
          <summary class="flex items-center justify-between gap-2 select-none">
            <span class="flex items-center gap-2 min-w-0"><span class="audit-chevron text-xs text-[var(--muted-foreground)] shrink-0">▸</span><span class="text-sm font-semibold">Total Energy Crossover Curves (${esc(ds.meta.hostname)} · ${esc(wl.toUpperCase())})</span></span>
            <span class="text-xs text-[var(--muted-foreground)] shrink-0">Chart</span>
          </summary>
          <div class="space-y-2 pt-2 border-t border-[var(--card-border)]">
            <div class="w-full overflow-x-auto">${renderBatterySimSvg(baseLines, state.simPext)}</div>
            <div class="p-2.5 rounded-lg bg-[var(--secondary)] text-xs text-[var(--muted-foreground)]">
              <b>Takeaway:</b> At <b>P_ext = ${state.simPext.toFixed(1)} W</b>, <b>${bestAtP ? esc(bestAtP.label) : "n/a"}</b> uses the least total system energy (<b>${bestAtP ? fmt(bestAtP.eAt, 1) : "n/a"} J</b>). When screen brightness or peripheral draw increases, steeper lines (slower caps) quickly lose to faster caps.
            </div>
          </div>
        </details>

        <details data-panel-key="bat_table" ${isPanelOpen("bat_table", true) ? "open" : ""} class="audit-accordion lg:col-span-2 bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-3 min-w-0">
          <summary class="flex items-center justify-between gap-2 select-none">
            <span class="flex items-center gap-2"><span class="audit-chevron text-xs text-[var(--muted-foreground)]">▸</span><h3 class="text-sm font-semibold">Ranking at P_ext = ${state.simPext.toFixed(1)} W</h3></span>
            <span class="text-xs text-[var(--muted-foreground)]">Table</span>
          </summary>
          <div class="space-y-3 pt-2 border-t border-[var(--card-border)]">
            <div class="table-scroll">
              <table class="data-table w-full text-xs text-left border-collapse tabular-nums">
                <thead>
                  <tr class="border-b border-[var(--border)] text-[var(--muted-foreground)]">
                    <th class="py-1.5 pr-2">Point</th>
                    <th class="py-1.5 pr-2">Base J</th>
                    <th class="py-1.5 pr-2">+Ext J</th>
                    <th class="py-1.5 pr-2">Total J</th>
                    <th class="py-1.5">vs Best</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-[var(--card-border)]">
                  ${rankedLines.map((l, idx) => {
                    const diffPct = bestAtP && bestAtP.eAt > 0 ? ((l.eAt - bestAtP.eAt) / bestAtP.eAt) * 100 : 0;
                    return `<tr class="${idx === 0 ? "font-semibold text-[var(--success)]" : ""}">
                      <td class="py-1.5 pr-2">${esc(l.label)}${isNum(l.batMeasured) ? ` <span class="text-[var(--muted-foreground)]">(meas ${fmt(l.batMeasured, 1)}J)</span>` : ""}</td>
                      <td class="py-1.5 pr-2">${fmt(l.e0, 1)}</td>
                      <td class="py-1.5 pr-2">+${fmt(l.dur * state.simPext, 1)}</td>
                      <td class="py-1.5 pr-2">${fmt(l.eAt, 1)}</td>
                      <td class="py-1.5">${idx === 0 ? "Optimal" : `+${diffPct.toFixed(1)}%`}</td>
                    </tr>`;
                  }).join("")}
                </tbody>
              </table>
            </div>
            ${crossovers.length ? `<div class="pt-2 border-t border-[var(--card-border)] space-y-1">
              <div class="text-xs font-semibold text-[var(--foreground)]">Crossover Thresholds</div>
              ${crossovers.slice(0, 6).map((c) => `<div class="text-xs text-[var(--muted-foreground)]">${esc(c.a)} ↔ ${esc(c.b)} cross at <b class="text-[var(--foreground)]">${c.pCross.toFixed(2)} W</b></div>`).join("")}
            </div>` : ""}
          </div>
        </details>
      `;
    }

    let html = `
      <section class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div class="flex items-center gap-2">
              <h2 class="text-sm font-semibold">Battery Platform Overhead Model — <span class="font-mono">E_total = E_base + P_ext × t</span></h2>
              ${termBadge("p_ext")}
              ${termBadge("bat_j")}
            </div>
            <p class="text-xs text-[var(--muted-foreground)] mt-0.5">Simulates real full-system battery energy by adding external platform draw (backlight, RAM, VRM losses, Wi-Fi, NVMe) over task duration.</p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <select id="ctrl-sim-wl" class="text-xs bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] rounded-lg px-2 py-1">
              <option value="st" ${wl === "st" ? "selected" : ""}>Single-Thread (st)</option>
              <option value="mt" ${wl === "mt" ? "selected" : ""}>Multi-Thread (mt)</option>
            </select>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-3 sm:gap-4 pt-2 border-t border-[var(--card-border)]">
          <label class="flex flex-wrap sm:flex-nowrap items-center gap-2 sm:gap-3 text-xs w-full sm:flex-1 min-w-0">
            <span class="text-[var(--muted-foreground)] whitespace-nowrap">External Platform Overhead <b id="sim-pext-val" class="text-[var(--foreground)] tabular-nums">${state.simPext.toFixed(1)} W</b></span>
            <input id="ctrl-sim-pext" type="range" min="0" max="20" step="0.5" value="${state.simPext}" class="w-full accent-[var(--primary)] cursor-pointer min-w-0" />
          </label>
          <div class="flex flex-wrap gap-1.5">
            ${presets.map((p) => `<button type="button" data-pext="${p.val}" class="sim-preset-btn text-xs px-2.5 py-1 rounded-lg border border-[var(--border)] ${Math.abs(state.simPext - p.val) < 0.01 ? "bg-[var(--primary)] text-[var(--primary-foreground)]" : "bg-[var(--secondary)] text-[var(--secondary-foreground)]"}">${esc(p.label)}</button>`).join("")}
            ${isNum(impliedMedPext) && impliedMedPext >= 0 && impliedMedPext <= 20 ? `<button type="button" data-measured="1" data-pext="${impliedMedPext.toFixed(1)}" class="sim-preset-btn text-xs px-2.5 py-1 rounded-lg border border-[var(--success)] bg-[var(--secondary)] text-[var(--success)]">Match Measured (${impliedMedPext.toFixed(1)} W)</button>` : ""}
          </div>
        </div>

        ${isNum(impliedMedPext) ? `<div class="p-2.5 rounded-lg bg-[var(--accent)] border border-[var(--card-border)] text-xs text-[var(--foreground)]">
          <b>Real battery telemetry active on this run:</b> Difference between measured <code>bat_j</code> and <code>RAPL</code> implies an actual external platform overhead of <b>${impliedMedPext.toFixed(2)} W</b> during ${wl.toUpperCase()}.
        </div>` : ""}

        <div class="flex flex-wrap items-center gap-1.5 pt-2 border-t border-[var(--card-border)]">
          <span class="text-xs font-semibold text-[var(--muted-foreground)] mr-1">Sections:</span>
          ${renderPanelPill("bat_chart", "Crossover Curves")}
          ${renderPanelPill("bat_table", "Ranking Table")}
        </div>
      </section>

      <div id="sim-results-mount" class="grid grid-cols-1 lg:grid-cols-5 gap-4 items-start">
        ${renderSimResultsHtml()}
      </div>
    `;

    root.innerHTML = html;
    attachTooltips(root);
    attachTermChips(root);
    wirePanelToggles(root);

    function updateBatterySimOutput() {
      const valEl = document.getElementById("sim-pext-val");
      if (valEl) valEl.textContent = `${state.simPext.toFixed(1)} W`;
      for (const btn of root.querySelectorAll(".sim-preset-btn")) {
        if (btn.getAttribute("data-measured") === "1") continue;
        const active = Math.abs(state.simPext - parseFloat(btn.getAttribute("data-pext"))) < 0.01;
        btn.classList.toggle("bg-[var(--primary)]", active);
        btn.classList.toggle("text-[var(--primary-foreground)]", active);
        btn.classList.toggle("bg-[var(--secondary)]", !active);
        btn.classList.toggle("text-[var(--secondary-foreground)]", !active);
      }
      const mount = document.getElementById("sim-results-mount");
      if (mount) {
        mount.innerHTML = renderSimResultsHtml();
        attachTooltips(mount);
        wirePanelToggles(mount, root);
      }
    }

    document.getElementById("ctrl-sim-wl").addEventListener("change", (e) => { state.simWorkload = e.target.value; renderCurrentTab(); });
    const simSlider = document.getElementById("ctrl-sim-pext");
    simSlider.addEventListener("input", (e) => {
      state.simPext = parseFloat(e.target.value);
      updateBatterySimOutput();
    });
    for (const btn of root.querySelectorAll(".sim-preset-btn")) {
      btn.addEventListener("click", () => {
        state.simPext = parseFloat(btn.getAttribute("data-pext"));
        simSlider.value = String(state.simPext);
        updateBatterySimOutput();
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Page 6: Compare & Diagnostics (Type-Safe Presets + Audit + Raw Data)
  // ---------------------------------------------------------------------------
  function renderCompare(root) {
    if (!state.datasets.length) {
      root.innerHTML = renderEmptyState();
      return;
    }

    let html = `
      <div class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-2.5 space-y-2 min-w-0 max-w-full">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap gap-1.5">
            <button type="button" data-subtab="compare" class="cmp-subtab-btn text-xs font-medium px-3 py-1.5 rounded-lg transition ${state.compareSubTab === "compare" ? "bg-[var(--primary)] text-[var(--primary-foreground)]" : "bg-[var(--secondary)] text-[var(--secondary-foreground)]"}">Cross-Run Comparison</button>
            <button type="button" data-subtab="raw" class="cmp-subtab-btn text-xs font-medium px-3 py-1.5 rounded-lg transition ${state.compareSubTab === "raw" ? "bg-[var(--primary)] text-[var(--primary-foreground)]" : "bg-[var(--secondary)] text-[var(--secondary-foreground)]"}">Anomalies &amp; Raw Data (CSV)</button>
          </div>
          <span class="text-xs text-[var(--muted-foreground)] px-2">${state.datasets.length} loaded dataset(s)</span>
        </div>
        ${state.compareSubTab === "compare" ? `
          <div class="flex flex-wrap items-center gap-1.5 pt-2 border-t border-[var(--card-border)]">
            <span class="text-xs font-semibold text-[var(--muted-foreground)] mr-1">Sections:</span>
            ${renderPanelPill("cmp_selector", "Run Selector")}
            ${renderPanelPill("cmp_bars", "Side-by-Side")}
            ${renderPanelPill("cmp_strip", "Stability")}
            ${renderPanelPill("cmp_meta_table", "Metadata Table")}
          </div>
        ` : ""}
      </div>
    `;

    if (state.compareSubTab === "compare") {
      const selectedRuns = state.datasets.filter((d) => state.compareUids.has(d.uid));
      const runsToCompare = selectedRuns.length ? selectedRuns : state.datasets.slice(0, 2);

      const hostGroups = new Map();
      for (const d of state.datasets) {
        if (!hostGroups.has(d.meta.hostname)) hostGroups.set(d.meta.hostname, []);
        hostGroups.get(d.meta.hostname).push(d);
      }

      const metrics = [
        { id: "norm_energy", label: "Normalized Energy (J / 100k units)" },
        { id: "rapl_norm", label: "RAPL CPU Norm Energy (J / 100k units)" },
        { id: "throughput", label: "Throughput (units / s)" },
        { id: "efficiency", label: "Efficiency (units / J)" },
        { id: "rapl_w", label: "RAPL Average Power (W)" },
        { id: "gpu_w", label: "AMDGPU Power (W)" },
        { id: "total_w", label: "Total / SoC Power (W)" },
        { id: "p95", label: "Burst p95 Latency (ms)" },
        { id: "tmax", label: "Peak Temperature (°C)" }
      ];

      const { barsSvg, stripSvg } = renderCompareBarsAndStripSvg(runsToCompare, state.compareWorkload, state.compareMetric);
      const cmpSelOpen = isPanelOpen("cmp_selector", true);

      html += `
        <section data-panel-key="cmp_selector" class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-3 min-w-0 max-w-full">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2 min-w-0">
              <button type="button" data-collapse-toggle="cmp_selector" aria-expanded="${cmpSelOpen}" class="collapse-trigger inline-flex items-center gap-2 text-left cursor-pointer bg-transparent border-0 p-0 text-[var(--foreground)]">
                <span class="audit-chevron text-xs text-[var(--muted-foreground)]">▸</span>
                <span class="text-sm font-semibold">Run Selector &amp; Presets</span>
              </button>
              <span class="text-xs px-2 py-0.5 rounded-full bg-[var(--secondary)] border border-[var(--card-border)] text-[var(--muted-foreground)] tabular-nums">${runsToCompare.length} selected</span>
            </div>
            <div class="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
              <select id="ctrl-cmp-wl" class="text-xs bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] rounded-lg px-2 py-1 max-w-full min-w-0">
                ${WORKLOADS.map((w) => `<option value="${w}" ${state.compareWorkload === w ? "selected" : ""}>${esc(w.toUpperCase())}</option>`).join("")}
              </select>
              <select id="ctrl-cmp-metric" class="text-xs bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] rounded-lg px-2 py-1 max-w-full min-w-0">
                ${metrics.map((m) => `<option value="${m.id}" ${state.compareMetric === m.id ? "selected" : ""}>${esc(m.label)}</option>`).join("")}
              </select>
            </div>
          </div>

          <div data-collapse-body="cmp_selector" class="${cmpSelOpen ? "" : "hidden"} space-y-3 pt-2 border-t border-[var(--card-border)]">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="text-xs font-semibold text-[var(--foreground)]">Type-Safe Presets:</span>
              <button type="button" data-cmp-preset="latest-cpu" class="cmp-preset text-xs px-2.5 py-1 rounded-lg bg-[var(--secondary)] text-[var(--secondary-foreground)] border border-[var(--border)]">Latest CPU / Host</button>
              <button type="button" data-cmp-preset="latest-gpu" class="cmp-preset text-xs px-2.5 py-1 rounded-lg bg-[var(--secondary)] text-[var(--secondary-foreground)] border border-[var(--border)]">Latest GPU / Host</button>
              ${Array.from(hostGroups.entries()).filter(([, list]) => list.filter((d) => classifyRunKind(d).kind === "cpu-sweep").length >= 2).map(([h]) =>
                `<button type="button" data-cmp-preset="host-cpu:${esc(h)}" class="cmp-preset text-xs px-2.5 py-1 rounded-lg bg-[var(--secondary)] text-[var(--secondary-foreground)] border border-[var(--border)]">${esc(h)}: CPU Sweeps</button>`
              ).join("")}
            </div>

            <div class="flex flex-wrap gap-2 pt-2 border-t border-[var(--card-border)]">
              ${state.datasets.map((ds) => {
                const checked = runsToCompare.some((r) => r.uid === ds.uid);
                const k = classifyRunKind(ds);
                return `<label class="inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-lg bg-[var(--secondary)] border ${checked ? "border-[var(--primary)]" : "border-[var(--card-border)]"} cursor-pointer max-w-full">
                  <input type="checkbox" class="cmp-run-chk accent-[var(--primary)]" value="${esc(ds.uid)}" ${checked ? "checked" : ""} />
                  <span class="px-1 rounded bg-[var(--card)] border border-[var(--card-border)] font-semibold">${esc(k.badge)}</span>
                  <span class="truncate"><b>${esc(ds.meta.hostname)}</b> · ${esc(shortTime(ds.meta.timestamp))} · ${esc(ds.powerSrc)}</span>
                </label>`;
              }).join("")}
            </div>
          </div>
        </section>

        <div class="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
          <details data-panel-key="cmp_bars" ${isPanelOpen("cmp_bars", true) ? "open" : ""} class="audit-accordion bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-2 min-w-0">
            <summary class="flex items-center justify-between gap-2 select-none">
              <span class="flex items-center gap-2 min-w-0"><span class="audit-chevron text-xs text-[var(--muted-foreground)] shrink-0">▸</span><span class="text-sm font-semibold">Side-by-Side Run Comparison (Median &amp; Min–Max)</span></span>
              <span class="text-xs text-[var(--muted-foreground)] shrink-0">Chart</span>
            </summary>
            <div class="w-full overflow-x-auto pt-2 border-t border-[var(--card-border)]">${barsSvg}</div>
          </details>
          <details data-panel-key="cmp_strip" ${isPanelOpen("cmp_strip", true) ? "open" : ""} class="audit-accordion bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-2 min-w-0">
            <summary class="flex items-center justify-between gap-2 select-none">
              <span class="flex items-center gap-2 min-w-0"><span class="audit-chevron text-xs text-[var(--muted-foreground)] shrink-0">▸</span><span class="text-sm font-semibold">Repetition-by-Repetition Stability (Outlier Detection)</span></span>
              <span class="text-xs text-[var(--muted-foreground)] shrink-0">Chart</span>
            </summary>
            <div class="w-full overflow-x-auto pt-2 border-t border-[var(--card-border)]">${stripSvg}</div>
          </details>
        </div>

        <details data-panel-key="cmp_meta_table" ${isPanelOpen("cmp_meta_table", true) ? "open" : ""} class="audit-accordion bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-2">
          <summary class="flex items-center justify-between gap-2 select-none">
            <span class="flex items-center gap-2"><span class="audit-chevron text-xs text-[var(--muted-foreground)]">▸</span><h2 class="text-sm font-semibold">Metadata &amp; Calibration Diff</h2></span>
            <span class="text-xs text-[var(--muted-foreground)]">Show/hide table</span>
          </summary>
          <div class="table-scroll pt-2 border-t border-[var(--card-border)]">
            <table class="data-table w-full text-xs text-left border-collapse tabular-nums">
              <thead>
                <tr class="border-b border-[var(--border)] text-[var(--muted-foreground)]">
                  <th class="py-2 pr-3">Property</th>
                  ${runsToCompare.map((d) => `<th class="py-2 pr-3">${esc(d.meta.hostname)} (${esc(shortTime(d.meta.timestamp))})</th>`).join("")}
                </tr>
              </thead>
              <tbody class="divide-y divide-[var(--card-border)]">
                ${[
                  ["Filename", (d) => d.filename],
                  ["Run Kind", (d) => classifyRunKind(d).label],
                  ["Power Source", (d) => d.powerSrc],
                  ["Kernel", (d) => d.meta.kernel],
                  ["PPD Version", (d) => d.meta.ppd_version || "n/a"],
                  ["Calibration Rate", (d) => d.cal.rate ? `${fmt(d.cal.rate, 1)} u/s` : "n/a"],
                  ["Work / Burst Units", (d) => `${d.cal.work_units || "?"} / ${d.cal.burst_units || "?"}`],
                  ["Config SHA-256", (d) => d.meta.config_sha256 ? d.meta.config_sha256.slice(0, 12) + "…" : "none"],
                  ["GPU Power Model", (d) => d.meta.gpu_is_soc ? "APU SoC (non-additive)" : "Discrete GPU (additive)"],
                  ["Warnings", (d) => String(d.anomalies.filter((a) => a.severity === "warning").length)]
                ].map(([label, fn]) => {
                  const vals = runsToCompare.map(fn);
                  const differs = new Set(vals).size > 1;
                  return `<tr class="${differs ? "bg-[var(--secondary)]/60" : ""}">
                    <td class="py-1.5 pr-3 font-medium text-[var(--muted-foreground)]">${esc(label)}</td>
                    ${vals.map((v) => `<td class="py-1.5 pr-3">${esc(v)}</td>`).join("")}
                  </tr>`;
                }).join("")}
              </tbody>
            </table>
          </div>
        </details>
      `;

      root.innerHTML = html;
      attachTooltips(root);
      wirePanelToggles(root);
      wireCompareEvents(root);
    } else {
      const container = document.createElement("div");
      renderRawAndAnomalies(container);
      root.innerHTML = html + `<div id="raw-subview-mount">${container.innerHTML}</div>`;
      wirePanelToggles(root);
      wireCompareEvents(root);
      wireRawEvents(root);
    }
  }

  function wireCompareEvents(root) {
    for (const btn of root.querySelectorAll(".cmp-subtab-btn[data-subtab]")) {
      btn.addEventListener("click", () => {
        state.compareSubTab = btn.getAttribute("data-subtab");
        renderCurrentTab();
      });
    }
    const wlSel = document.getElementById("ctrl-cmp-wl");
    if (wlSel) wlSel.addEventListener("change", (e) => { state.compareWorkload = e.target.value; renderCurrentTab(); });
    const metSel = document.getElementById("ctrl-cmp-metric");
    if (metSel) metSel.addEventListener("change", (e) => { state.compareMetric = e.target.value; renderCurrentTab(); });
    for (const chk of root.querySelectorAll(".cmp-run-chk")) {
      chk.addEventListener("change", () => {
        if (chk.checked) state.compareUids.add(chk.value);
        else state.compareUids.delete(chk.value);
        renderCurrentTab();
      });
    }
    for (const btn of root.querySelectorAll(".cmp-preset[data-cmp-preset]")) {
      btn.addEventListener("click", () => {
        const preset = btn.getAttribute("data-cmp-preset");
        state.compareUids.clear();
        if (preset === "latest-cpu" || preset === "latest-gpu") {
          const wantKind = preset === "latest-cpu" ? "cpu-sweep" : "gpu-sweep";
          const byHost = new Map();
          for (const d of state.datasets) {
            if (classifyRunKind(d).kind !== wantKind) continue;
            if (!byHost.has(d.meta.hostname)) byHost.set(d.meta.hostname, []);
            byHost.get(d.meta.hostname).push(d);
          }
          for (const [, list] of byHost.entries()) {
            list.sort((a, b) => String(a.meta.timestamp).localeCompare(String(b.meta.timestamp)));
            state.compareUids.add(list[list.length - 1].uid);
          }
          if (wantKind === "gpu-sweep" && (state.compareWorkload === "st" || state.compareWorkload === "mt")) {
            state.compareWorkload = "idle";
          } else if (wantKind === "cpu-sweep" && state.compareWorkload === "idle") {
            state.compareWorkload = "st";
          }
        } else if (preset.startsWith("host-cpu:")) {
          const host = preset.slice("host-cpu:".length);
          state.datasets
            .filter((d) => d.meta.hostname === host && classifyRunKind(d).kind === "cpu-sweep")
            .forEach((d) => state.compareUids.add(d.uid));
          if (state.compareWorkload === "idle") state.compareWorkload = "st";
        }
        renderCurrentTab();
      });
    }
  }

  function filterRawRuns(datasets, filters) {
    const f = filters || {};
    const out = [];
    for (const ds of datasets || []) {
      if (!ds || !ds.meta) continue;
      if (f.host && f.host !== "all" && ds.meta.hostname !== f.host) continue;
      if (f.runUid && f.runUid !== "all" && ds.uid !== f.runUid) continue;
      if (f.kind && f.kind !== "all" && classifyRunKind(ds).kind !== f.kind) continue;
      const pwr = ds.powerSrc || powerSourceLabel(ds);
      if (f.power && f.power !== "all" && pwr !== f.power) continue;
      const flaggedKeys = new Set((ds.anomalies || []).filter((a) => a.severity === "warning").flatMap((a) => a.keys));
      for (const r of ds.runs || []) {
        if (f.workload && f.workload !== "all" && r.workload !== f.workload) continue;
        if (f.condition && f.condition !== "all" && r.condition !== f.condition) continue;
        if (f.boost && f.boost !== "all" && String(r.boost) !== String(f.boost)) continue;
        const isFlagged = Boolean(r.drift_str) || !r.settled || flaggedKeys.has(r.pointKey);
        if (f.onlyAnomalies && !isFlagged) continue;
        if (f.hotOnly && !(isNum(r.tmax) && r.tmax >= 75)) continue;
        out.push({ ds, r, isFlagged });
      }
    }
    return out;
  }

  function getRawFiltersFromState() {
    return {
      host: state.rawHostFilter,
      runUid: state.rawRunFilter,
      kind: state.rawKindFilter,
      power: state.rawPowerFilter,
      workload: state.rawWorkloadFilter,
      condition: state.rawConditionFilter,
      boost: state.rawBoostFilter,
      onlyAnomalies: state.rawOnlyAnomalies,
      hotOnly: state.rawHotOnly
    };
  }

  function sortRawRuns(rows) {
    const sortCol = state.rawSortCol;
    const sortDir = state.rawSortAsc ? 1 : -1;
    return rows.slice().sort((A, B) => {
      const va = sortCol === "host" ? A.ds.meta.hostname : A.r[sortCol];
      const vb = sortCol === "host" ? B.ds.meta.hostname : B.r[sortCol];
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      if (typeof va === "number" && typeof vb === "number") return (va - vb) * sortDir;
      return String(va).localeCompare(String(vb)) * sortDir;
    });
  }

  function renderRawAndAnomalies(root) {
    if (!state.datasets.length) {
      root.innerHTML = renderEmptyState();
      return;
    }

    const baseDatasets = getFilteredDatasets();
    const allHosts = Array.from(new Set(baseDatasets.map((d) => d.meta.hostname))).sort((a, b) => a.localeCompare(b));
    if (state.auditHostFilter !== "all" && !allHosts.includes(state.auditHostFilter)) state.auditHostFilter = "all";
    if (state.rawHostFilter !== "all" && !allHosts.includes(state.rawHostFilter)) state.rawHostFilter = "all";

    const rawHostDatasets = state.rawHostFilter === "all"
      ? baseDatasets
      : baseDatasets.filter((d) => d.meta.hostname === state.rawHostFilter);
    if (state.rawRunFilter !== "all" && !rawHostDatasets.some((d) => d.uid === state.rawRunFilter)) {
      state.rawRunFilter = "all";
    }

    const condScopeDatasets = state.rawRunFilter !== "all"
      ? rawHostDatasets.filter((d) => d.uid === state.rawRunFilter)
      : rawHostDatasets;
    const rawKinds = Array.from(new Set(rawHostDatasets.map((d) => classifyRunKind(d).kind))).sort();
    const rawPowers = Array.from(new Set(rawHostDatasets.map((d) => d.powerSrc || powerSourceLabel(d)))).sort();
    const rawConditions = Array.from(new Set(condScopeDatasets.flatMap((d) => d.runs.map((r) => r.condition)))).sort((a, b) => a.localeCompare(b));
    if (state.rawConditionFilter !== "all" && !rawConditions.includes(state.rawConditionFilter)) {
      state.rawConditionFilter = "all";
    }

    const totalRawCount = baseDatasets.reduce((acc, d) => acc + d.runs.length, 0);
    const filteredRuns = sortRawRuns(filterRawRuns(baseDatasets, getRawFiltersFromState()));

    const auditList = baseDatasets
      .filter((ds) => state.auditHostFilter === "all" || ds.meta.hostname === state.auditHostFilter)
      .slice()
      .sort((a, b) => {
        const hc = String(a.meta.hostname).localeCompare(String(b.meta.hostname));
        return hc !== 0 ? hc : String(b.meta.timestamp).localeCompare(String(a.meta.timestamp));
      });
    const warningDatasets = auditList.filter((ds) => ds.anomalies.some((a) => a.severity === "warning"));
    const cleanDatasets = auditList.filter((ds) => !ds.anomalies.some((a) => a.severity === "warning"));

    function renderAuditItem(ds) {
      const warns = ds.anomalies.filter((a) => a.severity === "warning");
      const infos = ds.anomalies.filter((a) => a.severity !== "warning");
      const badgeTxt = warns.length
        ? `${warns.length} warn${infos.length ? ` · ${infos.length} info` : ""}`
        : (infos.length ? `Clean · ${infos.length} info` : "Clean");
      const badgeCls = warns.length
        ? "text-[var(--warning)] border-[var(--warning)]/50"
        : "text-[var(--success)] border-[var(--success)]/40";
      const previewTxt = warns.length ? ` — ${esc(warns[0].title)}` : "";

      return `
        <details class="audit-accordion audit-log-item rounded-lg bg-[var(--card)] border border-[var(--border)]">
          <summary class="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs select-none hover:bg-[var(--secondary)]/50 rounded-lg">
            <div class="flex items-center gap-2 min-w-0">
              <span class="audit-chevron text-[var(--muted-foreground)] shrink-0">▸</span>
              <span class="font-semibold text-[var(--foreground)]">${esc(ds.meta.hostname)} · ${esc(shortTime(ds.meta.timestamp))} · ${esc(classifyRunKind(ds).badge)}</span>
              ${previewTxt ? `<span class="text-[var(--warning)] truncate hidden sm:inline">${previewTxt}</span>` : ""}
            </div>
            <div class="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
              <span class="text-[var(--muted-foreground)] truncate max-w-[200px]">${esc(ds.filename)}</span>
              <span class="px-2 py-0.5 rounded-full bg-[var(--secondary)] border ${badgeCls} font-medium">${badgeTxt}</span>
            </div>
          </summary>
          <div class="px-3 pb-3 pt-2 border-t border-[var(--card-border)] space-y-1.5">
            ${ds.anomalies.length ? ds.anomalies.map((a) => `
              <div class="text-xs border-l-2 pl-2 ${a.severity === "warning" ? "border-[var(--warning)]" : "border-[var(--primary)]"}">
                <div class="font-medium ${a.severity === "warning" ? "text-[var(--warning)]" : "text-[var(--foreground)]"}">${esc(a.title)}</div>
                <div class="text-[var(--muted-foreground)]">${esc(a.detail)}</div>
              </div>
            `).join("") : `<div class="text-xs text-[var(--success)]">No anomalies detected.</div>`}
            ${!warns.length && ds.anomalies.length ? `<div class="text-xs text-[var(--success)] pt-1">No warnings detected (informational notes only).</div>` : ""}
          </div>
        </details>
      `;
    }

    root.innerHTML = `
      <section id="audit-main-card" data-panel-key="audit_main" class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-3 min-w-0">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2 min-w-0">
            <button type="button" data-collapse-toggle="audit_main" aria-expanded="${state.auditSectionOpen}" class="collapse-trigger inline-flex items-center gap-2 text-left cursor-pointer bg-transparent border-0 p-0 text-[var(--foreground)]">
              <span class="audit-chevron text-xs text-[var(--muted-foreground)]">▸</span>
              <span class="text-sm font-semibold">Anomaly &amp; Telemetry Quality Audit</span>
            </button>
            <span class="text-xs px-2 py-0.5 rounded-full bg-[var(--secondary)] border border-[var(--warning)]/50 text-[var(--warning)] tabular-nums">${warningDatasets.length} with warnings</span>
            <span class="text-xs px-2 py-0.5 rounded-full bg-[var(--secondary)] border border-[var(--success)]/40 text-[var(--success)] tabular-nums">${cleanDatasets.length} clean</span>
          </div>
          <div class="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
            <select id="ctrl-audit-host" class="text-xs bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] rounded-lg px-2 py-1 max-w-full min-w-0" title="Filter audit logs by system">
              <option value="all">All Hosts (${baseDatasets.length})</option>
              ${allHosts.map((h) => `<option value="${esc(h)}" ${state.auditHostFilter === h ? "selected" : ""}>${esc(h)}</option>`).join("")}
            </select>
            <button id="audit-expand-all" type="button" class="text-xs px-2.5 py-1 rounded-lg bg-[var(--secondary)] text-[var(--secondary-foreground)] border border-[var(--border)] hover:border-[var(--primary)]">Expand all</button>
            <button id="audit-collapse-all" type="button" class="text-xs px-2.5 py-1 rounded-lg bg-[var(--secondary)] text-[var(--secondary-foreground)] border border-[var(--border)] hover:border-[var(--primary)]">Collapse all</button>
          </div>
        </div>

        <div data-collapse-body="audit_main" class="${state.auditSectionOpen ? "" : "hidden"} space-y-3 pt-2 border-t border-[var(--card-border)]">
          <details id="audit-warn-group" ${state.auditWarnGroupOpen ? "open" : ""} class="audit-accordion rounded-xl border border-[var(--warning)]/50 bg-[var(--secondary)]/40 p-3 space-y-2">
            <summary class="flex items-center justify-between gap-2 text-xs font-semibold text-[var(--warning)] select-none">
              <span class="flex items-center gap-2">
                <span class="audit-chevron">▸</span>
                <span>Logs with Warnings (${warningDatasets.length})</span>
              </span>
              <span class="text-[var(--muted-foreground)] font-normal">Click any log to expand details</span>
            </summary>
            <div class="space-y-2 pt-1">
              ${warningDatasets.length ? warningDatasets.map((ds) => renderAuditItem(ds)).join("") : `<div class="text-xs text-[var(--success)] px-1">No warnings across matching logs.</div>`}
            </div>
          </details>

          <details id="audit-clean-group" ${state.auditCleanGroupOpen ? "open" : ""} class="audit-accordion rounded-xl border border-[var(--success)]/40 bg-[var(--secondary)]/40 p-3 space-y-2">
            <summary class="flex items-center justify-between gap-2 text-xs font-semibold text-[var(--success)] select-none">
              <span class="flex items-center gap-2">
                <span class="audit-chevron">▸</span>
                <span>Clean Logs — No Warnings (${cleanDatasets.length})</span>
              </span>
              <span class="text-[var(--muted-foreground)] font-normal">Clean telemetry (${cleanDatasets.length} files)</span>
            </summary>
            <div class="space-y-2 pt-1">
              ${cleanDatasets.length ? cleanDatasets.map((ds) => renderAuditItem(ds)).join("") : `<div class="text-xs text-[var(--muted-foreground)] px-1">No completely warning-free logs in current filter.</div>`}
            </div>
          </details>
        </div>
      </section>

      <section id="raw-main-card" data-panel-key="raw_main" class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-3 mt-4 min-w-0">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2 min-w-0">
            <button type="button" data-collapse-toggle="raw_main" aria-expanded="${state.rawSectionOpen}" class="collapse-trigger inline-flex items-center gap-2 text-left cursor-pointer bg-transparent border-0 p-0 text-[var(--foreground)]">
              <span class="audit-chevron text-xs text-[var(--muted-foreground)]">▸</span>
              <span class="text-sm font-semibold">Raw Telemetry Data</span>
            </button>
            <span class="text-xs px-2 py-0.5 rounded-full bg-[var(--secondary)] border border-[var(--card-border)] text-[var(--muted-foreground)] tabular-nums">${filteredRuns.length} / ${totalRawCount} rows</span>
          </div>
          <button id="btn-export-csv" type="button" class="text-xs px-2.5 py-1 rounded-lg bg-[var(--secondary)] text-[var(--secondary-foreground)] border border-[var(--border)] hover:border-[var(--primary)]">Export CSV</button>
        </div>

        <div data-collapse-body="raw_main" class="${state.rawSectionOpen ? "" : "hidden"} space-y-3 pt-2 border-t border-[var(--card-border)]">
          <div class="flex flex-wrap items-center gap-2 text-xs">
            <select id="ctrl-raw-host" class="bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] rounded-lg px-2 py-1" title="Filter table by system">
              <option value="all">All Hosts (${allHosts.length})</option>
              ${allHosts.map((h) => `<option value="${esc(h)}" ${state.rawHostFilter === h ? "selected" : ""}>${esc(h)}</option>`).join("")}
            </select>
            <select id="ctrl-raw-run" class="bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] rounded-lg px-2 py-1">
              <option value="all">All Runs (${rawHostDatasets.length})</option>
              ${rawHostDatasets.map((d) => `<option value="${esc(d.uid)}" ${state.rawRunFilter === d.uid ? "selected" : ""}>${esc(d.meta.hostname)} ${esc(shortTime(d.meta.timestamp))} (${esc(classifyRunKind(d).badge)})</option>`).join("")}
            </select>
            <select id="ctrl-raw-kind" class="bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] rounded-lg px-2 py-1">
              <option value="all">All Types</option>
              ${rawKinds.map((k) => `<option value="${esc(k)}" ${state.rawKindFilter === k ? "selected" : ""}>${esc(k)}</option>`).join("")}
            </select>
            <select id="ctrl-raw-power" class="bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] rounded-lg px-2 py-1">
              <option value="all">All Power</option>
              ${rawPowers.map((p) => `<option value="${esc(p)}" ${state.rawPowerFilter === p ? "selected" : ""}>${esc(p)}</option>`).join("")}
            </select>
            <select id="ctrl-raw-wl" class="bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] rounded-lg px-2 py-1">
              <option value="all">All Workloads</option>
              ${WORKLOADS.map((w) => `<option value="${w}" ${state.rawWorkloadFilter === w ? "selected" : ""}>${w}</option>`).join("")}
            </select>
            <select id="ctrl-raw-cond" class="bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] rounded-lg px-2 py-1">
              <option value="all">All Caps/Cond (${rawConditions.length})</option>
              ${rawConditions.map((c) => `<option value="${esc(c)}" ${state.rawConditionFilter === c ? "selected" : ""}>${esc(c)}</option>`).join("")}
            </select>
            <select id="ctrl-raw-boost" class="bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] rounded-lg px-2 py-1">
              <option value="all" ${state.rawBoostFilter === "all" ? "selected" : ""}>Boost: All</option>
              <option value="0" ${state.rawBoostFilter === "0" ? "selected" : ""}>Boost: OFF (0)</option>
              <option value="1" ${state.rawBoostFilter === "1" ? "selected" : ""}>Boost: ON (1)</option>
            </select>
            <label class="inline-flex items-center gap-1.5 cursor-pointer px-2 py-1 rounded-lg bg-[var(--secondary)] border border-[var(--border)]">
              <input id="ctrl-raw-anom" type="checkbox" class="accent-[var(--primary)]" ${state.rawOnlyAnomalies ? "checked" : ""} />
              <span>Flagged only</span>
            </label>
            <label class="inline-flex items-center gap-1.5 cursor-pointer px-2 py-1 rounded-lg bg-[var(--secondary)] border border-[var(--border)]">
              <input id="ctrl-raw-hot" type="checkbox" class="accent-[var(--primary)]" ${state.rawHotOnly ? "checked" : ""} />
              <span>Hot ≥ 75 °C</span>
            </label>
            <button id="ctrl-raw-reset" type="button" class="px-2.5 py-1 rounded-lg bg-[var(--secondary)] text-[var(--secondary-foreground)] border border-[var(--border)] hover:border-[var(--primary)]">Reset</button>
          </div>

          <div class="table-scroll">
            <table class="data-table w-full text-xs text-left border-collapse tabular-nums">
              <thead>
                <tr class="border-b border-[var(--border)] text-[var(--muted-foreground)]">
                  ${[
                    ["host", "Host"], ["rep", "Rep"], ["profile", "Profile"], ["condition", "Cond"],
                    ["workload", "WL"], ["cap_mhz", "Cap"], ["boost", "Bst"], ["gpu_dpm", "GPU"],
                    ["rapl_j", "RAPL J"], ["rapl_w", "RAPL W"], ["gpu_w", "GPU W"], ["total_w", "Total W"],
                    ["bat_w", "Bat W"], ["dur_s", "Dur s"], ["p95", "p95 ms"], ["fpeak", "Peak MHz"],
                    ["t0", "T0 °C"], ["tmax", "Tmax °C"]
                  ].map(([col, lbl]) => `<th class="py-1.5 pr-2 cursor-pointer hover:text-[var(--foreground)]" data-sort="${col}">${esc(lbl)}${state.rawSortCol === col ? (state.rawSortAsc ? " ▲" : " ▼") : ""}</th>`).join("")}
                </tr>
              </thead>
              <tbody class="divide-y divide-[var(--card-border)]">
                ${filteredRuns.map(({ ds, r, isFlagged }) => `
                  <tr class="${isFlagged ? "bg-[var(--secondary)]/60" : ""}">
                    <td class="py-1.5 pr-2">${esc(ds.meta.hostname)} <span class="text-[var(--muted-foreground)]">${esc(shortDate(ds.meta.timestamp).slice(5, 10))}</span></td>
                    <td class="py-1.5 pr-2">${r.rep + 1}</td>
                    <td class="py-1.5 pr-2">${esc(r.profile)}</td>
                    <td class="py-1.5 pr-2">${esc(r.condition)}</td>
                    <td class="py-1.5 pr-2 uppercase">${esc(r.workload)}</td>
                    <td class="py-1.5 pr-2">${r.cap_mhz || "—"}</td>
                    <td class="py-1.5 pr-2">${r.boost == null ? "—" : r.boost}</td>
                    <td class="py-1.5 pr-2">${esc(r.gpu_dpm || "—")}</td>
                    <td class="py-1.5 pr-2">${fmt(r.rapl_j, 1)}</td>
                    <td class="py-1.5 pr-2">${fmt(r.rapl_w, 2)}</td>
                    <td class="py-1.5 pr-2">${fmt(r.gpu_w, 2)}</td>
                    <td class="py-1.5 pr-2">${fmt(r.total_w, 2)}</td>
                    <td class="py-1.5 pr-2">${fmt(r.bat_w, 2)}</td>
                    <td class="py-1.5 pr-2">${fmt(r.dur_s, 2)}</td>
                    <td class="py-1.5 pr-2">${fmt(r.p95, 1)}</td>
                    <td class="py-1.5 pr-2">${fmt(r.fpeak, 0)}</td>
                    <td class="py-1.5 pr-2">${fmt(r.t0, 1)}</td>
                    <td class="py-1.5 pr-2 ${isNum(r.tmax) && r.tmax >= 75 ? (r.tmax >= 90 ? "text-[var(--error)] font-semibold" : "text-[var(--warning)] font-semibold") : ""}">${fmt(r.tmax, 1)}</td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    `;
  }

  function wireRawEvents(root) {
    const bindDetailsState = (id, key) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener("toggle", () => { state[key] = el.open; });
    };
    bindDetailsState("audit-warn-group", "auditWarnGroupOpen");
    bindDetailsState("audit-clean-group", "auditCleanGroupOpen");

    const auditHost = document.getElementById("ctrl-audit-host");
    if (auditHost) auditHost.addEventListener("change", (e) => { state.auditHostFilter = e.target.value; renderCurrentTab(); });

    const rHost = document.getElementById("ctrl-raw-host");
    const rRun = document.getElementById("ctrl-raw-run");
    const rKind = document.getElementById("ctrl-raw-kind");
    const rPwr = document.getElementById("ctrl-raw-power");
    const rWl = document.getElementById("ctrl-raw-wl");
    const rCond = document.getElementById("ctrl-raw-cond");
    const rBoost = document.getElementById("ctrl-raw-boost");
    const rAnom = document.getElementById("ctrl-raw-anom");
    const rHot = document.getElementById("ctrl-raw-hot");
    const rReset = document.getElementById("ctrl-raw-reset");

    if (rHost) {
      rHost.addEventListener("change", (e) => {
        state.rawHostFilter = e.target.value;
        state.rawRunFilter = "all";
        state.rawConditionFilter = "all";
        renderCurrentTab();
      });
    }
    if (rRun) rRun.addEventListener("change", (e) => { state.rawRunFilter = e.target.value; state.rawConditionFilter = "all"; renderCurrentTab(); });
    if (rKind) rKind.addEventListener("change", (e) => { state.rawKindFilter = e.target.value; renderCurrentTab(); });
    if (rPwr) rPwr.addEventListener("change", (e) => { state.rawPowerFilter = e.target.value; renderCurrentTab(); });
    if (rWl) rWl.addEventListener("change", (e) => { state.rawWorkloadFilter = e.target.value; renderCurrentTab(); });
    if (rCond) rCond.addEventListener("change", (e) => { state.rawConditionFilter = e.target.value; renderCurrentTab(); });
    if (rBoost) rBoost.addEventListener("change", (e) => { state.rawBoostFilter = e.target.value; renderCurrentTab(); });
    if (rAnom) rAnom.addEventListener("change", (e) => { state.rawOnlyAnomalies = e.target.checked; renderCurrentTab(); });
    if (rHot) rHot.addEventListener("change", (e) => { state.rawHotOnly = e.target.checked; renderCurrentTab(); });
    if (rReset) {
      rReset.addEventListener("click", () => {
        state.rawHostFilter = "all";
        state.rawRunFilter = "all";
        state.rawKindFilter = "all";
        state.rawPowerFilter = "all";
        state.rawWorkloadFilter = "all";
        state.rawConditionFilter = "all";
        state.rawBoostFilter = "all";
        state.rawOnlyAnomalies = false;
        state.rawHotOnly = false;
        renderCurrentTab();
      });
    }

    const auditExpand = document.getElementById("audit-expand-all");
    const auditCollapse = document.getElementById("audit-collapse-all");
    if (auditExpand) {
      auditExpand.addEventListener("click", () => {
        state.auditSectionOpen = true;
        state.auditWarnGroupOpen = true;
        state.auditCleanGroupOpen = true;
        const mainToggle = root.querySelector('[data-collapse-toggle="audit_main"]');
        if (mainToggle) mainToggle.setAttribute("aria-expanded", "true");
        const mainBody = root.querySelector('[data-collapse-body="audit_main"]');
        if (mainBody) mainBody.classList.remove("hidden");
        for (const el of root.querySelectorAll("#audit-main-card details.audit-accordion")) {
          el.open = true;
        }
      });
    }
    if (auditCollapse) {
      auditCollapse.addEventListener("click", () => {
        for (const el of root.querySelectorAll("details.audit-log-item")) el.open = false;
      });
    }

    for (const th of root.querySelectorAll("th[data-sort]")) {
      th.addEventListener("click", () => {
        const col = th.getAttribute("data-sort");
        if (state.rawSortCol === col) state.rawSortAsc = !state.rawSortAsc;
        else { state.rawSortCol = col; state.rawSortAsc = true; }
        renderCurrentTab();
      });
    }
    const expBtn = document.getElementById("btn-export-csv");
    if (expBtn) {
      expBtn.addEventListener("click", () => {
        const filteredRuns = sortRawRuns(filterRawRuns(getFilteredDatasets(), getRawFiltersFromState()));
        const headers = ["host", "timestamp", "rep", "profile", "condition", "workload", "cap_mhz", "boost", "epp", "gpu_dpm", "rapl_j", "rapl_w", "gpu_w", "total_w", "bat_w", "bat_j", "dur_s", "p95_ms", "fmean_mhz", "fpeak_mhz", "t0_c", "tmax_c", "drift"];
        const csvRows = [headers.join(",")];
        for (const { ds, r } of filteredRuns) {
          const vals = [ds.meta.hostname, ds.meta.timestamp, r.rep + 1, r.profile, r.condition, r.workload, r.cap_mhz, r.boost, r.epp, r.gpu_dpm, r.rapl_j, r.rapl_w, r.gpu_w, r.total_w, r.bat_w, r.bat_j, r.dur_s, r.p95, r.fmean, r.fpeak, r.t0, r.tmax, r.drift_str];
          csvRows.push(vals.map((v) => v == null ? "" : `"${String(v).replace(/"/g, '""')}"`).join(","));
        }
        const blob = new Blob([csvRows.join("\n")], { type: "text/csv;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "benchmark-export.csv";
        a.click();
        URL.revokeObjectURL(url);
      });
    }
  }

  function renderEmptyState() {
    return `<div class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-8 text-center space-y-2">
      <div class="text-base font-semibold">No benchmark datasets loaded</div>
      <div class="text-xs text-[var(--muted-foreground)]">Click <b>+ Load JSON</b> or drag and drop <code class="px-1 rounded bg-[var(--secondary)]">*.json</code> benchmark/sweep files onto this window.</div>
    </div>`;
  }

  // ---------------------------------------------------------------------------
  // Sidebar Explorer, Context Header & Routing
  // ---------------------------------------------------------------------------
  function syncHashFromState() {
    if (typeof window === "undefined" || !window.location) return;
    try {
      const idx = state.datasets.findIndex((d) => d.uid === state.primaryUid);
      const nextHash = `#page=${encodeURIComponent(state.activeTab)}` + (idx >= 0 ? `&run=${idx}` : "");
      if (window.location.hash !== nextHash) {
        history.replaceState(null, "", nextHash);
      }
    } catch (_) {
      // Ignore in restricted sandboxed viewers
    }
  }

  function applyHashToState() {
    if (typeof window === "undefined" || !window.location || !window.location.hash) return;
    try {
      const raw = window.location.hash.replace(/^#/, "");
      const params = new URLSearchParams(raw);
      const page = params.get("page");
      if (page && PAGES.some((p) => p.id === page)) {
        state.activeTab = page;
      }
      const runIdx = params.get("run");
      if (runIdx != null && /^\d+$/.test(runIdx)) {
        const ds = state.datasets[Number(runIdx)];
        if (ds) state.primaryUid = ds.uid;
      }
    } catch (_) {
      // Ignore malformed hashes
    }
  }

  function setDrawerOpen(open) {
    state.drawerOpen = Boolean(open);
    const drawer = document.getElementById("sidebar");
    const backdrop = document.getElementById("sidebar-backdrop");
    const btn = document.getElementById("sidebar-toggle-btn");
    if (drawer) drawer.classList.toggle("hidden", !state.drawerOpen);
    if (backdrop) backdrop.classList.toggle("hidden", !state.drawerOpen);
    if (btn) {
      btn.setAttribute("aria-expanded", String(state.drawerOpen));
      btn.classList.toggle("bg-[var(--card)]", state.drawerOpen);
    }
  }

  function renderSidebar() {
    const badge = document.getElementById("dataset-count-badge");
    if (badge) badge.textContent = `${state.datasets.length} run${state.datasets.length === 1 ? "" : "s"}`;

    const drawerBtn = document.getElementById("sidebar-toggle-btn");
    if (drawerBtn) drawerBtn.textContent = `☰ Runs (${state.datasets.length})`;

    const nav = document.getElementById("nav-pages");
    if (nav) {
      nav.innerHTML = PAGES.map((p) => {
        const active = state.activeTab === p.id;
        return `<button type="button" data-page="${p.id}" class="nav-page-btn whitespace-nowrap text-xs font-medium px-2.5 sm:px-3 py-1.5 rounded-lg border transition ${active ? "bg-[var(--primary)] text-[var(--primary-foreground)] border-[var(--primary)]" : "bg-[var(--secondary)] text-[var(--secondary-foreground)] border-[var(--card-border)] hover:border-[var(--primary)]"}">
          ${esc(p.label)}
        </button>`;
      }).join("");
      for (const btn of nav.querySelectorAll(".nav-page-btn")) {
        btn.addEventListener("click", () => {
          state.activeTab = btn.getAttribute("data-page");
          syncHashFromState();
          renderAll();
        });
      }
    }

    const kinds = [
      { id: "all", label: "All" },
      { id: "cpu-sweep", label: "CPU" },
      { id: "gpu-sweep", label: "GPU" },
      { id: "ab", label: "A/B" }
    ];
    const kBar = document.getElementById("kind-filter-bar");
    if (kBar) {
      kBar.innerHTML = kinds.map((k) => {
        const count = k.id === "all" ? state.datasets.length : state.datasets.filter((d) => classifyRunKind(d).kind === k.id).length;
        const active = state.kindFilter === k.id;
        return `<button type="button" data-kind="${k.id}" class="kind-pill text-xs px-2 py-0.5 rounded-full border transition ${active ? "bg-[var(--primary)] text-[var(--primary-foreground)] border-[var(--primary)]" : "bg-[var(--secondary)] text-[var(--secondary-foreground)] border-[var(--card-border)]"}">${esc(k.label)} (${count})</button>`;
      }).join("");
      for (const btn of kBar.querySelectorAll(".kind-pill")) {
        btn.addEventListener("click", () => {
          state.kindFilter = btn.getAttribute("data-kind");
          renderSidebar();
        });
      }
    }

    const filtered = getFilteredDatasets();
    const visLbl = document.getElementById("visible-runs-label");
    if (visLbl) visLbl.textContent = `${filtered.length} shown`;

    const primary = getPrimaryDataset();
    const tree = document.getElementById("run-tree");
    if (!tree) return;

    const byHost = new Map();
    for (const ds of filtered) {
      const h = ds.meta.hostname || "unknown";
      if (!byHost.has(h)) byHost.set(h, []);
      byHost.get(h).push(ds);
    }

    tree.innerHTML = Array.from(byHost.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([host, list]) => {
        const collapsed = state.collapsedHosts.has(host);
        const sortedList = list.slice().sort((a, b) => String(b.meta.timestamp).localeCompare(String(a.meta.timestamp)));
        const isSoc = sortedList[0] ? sortedList[0].meta.gpu_is_soc : false;
        return `<div class="rounded-lg border border-[var(--card-border)] bg-[var(--secondary)] overflow-hidden">
          <button type="button" data-toggle-host="${esc(host)}" class="host-tree-hdr w-full px-2.5 py-2 flex items-center justify-between gap-2 text-xs font-semibold text-[var(--foreground)] hover:bg-[var(--accent)]">
            <span class="truncate">${collapsed ? "▸" : "▾"} ${esc(host)} (${list.length})</span>
            <span class="text-xs font-normal text-[var(--muted-foreground)] shrink-0">${isSoc ? "APU" : "dGPU"}</span>
          </button>
          ${collapsed ? "" : `<div class="p-1.5 space-y-1 bg-[var(--card)] border-t border-[var(--card-border)]">
            ${sortedList.map((ds) => {
              const isPrim = primary && primary.uid === ds.uid;
              const k = classifyRunKind(ds);
              const warnN = ds.anomalies.filter((a) => a.severity === "warning").length;
              return `<div class="run-tree-item p-2 rounded-lg border cursor-pointer transition ${isPrim ? "bg-[var(--accent)] border-[var(--primary)]" : "bg-[var(--secondary)] border-[var(--card-border)] hover:border-[var(--primary)]"}" data-card-uid="${esc(ds.uid)}">
                <div class="flex items-center justify-between gap-1.5">
                  <div class="flex items-center gap-1.5 min-w-0">
                    <input type="checkbox" class="run-sel-chk accent-[var(--primary)]" data-sel-uid="${esc(ds.uid)}" ${ds.selected ? "checked" : ""} title="Include in curve overlays" />
                    <span class="text-xs font-semibold px-1.5 py-0.5 rounded bg-[var(--card)] border border-[var(--card-border)]">${esc(k.badge)}</span>
                    <span class="text-xs px-1.5 py-0.5 rounded bg-[var(--card)] text-[var(--muted-foreground)]">${esc(ds.powerSrc)}</span>
                    <span class="text-xs text-[var(--foreground)] tabular-nums truncate">${esc(shortTime(ds.meta.timestamp))}</span>
                  </div>
                  <button type="button" class="run-del-btn text-xs text-[var(--muted-foreground)] hover:text-[var(--error)] px-1" data-del-uid="${esc(ds.uid)}" title="Remove run">&times;</button>
                </div>
                <div class="flex items-center justify-between gap-2 mt-1 text-xs text-[var(--muted-foreground)]">
                  <span class="truncate">${ds.runs.length} runs · ${ds.cal.work_units || "?"}u</span>
                  <span class="${warnN ? "text-[var(--warning)]" : "text-[var(--success)]"}">${warnN ? `${warnN}!` : "ok"}</span>
                </div>
              </div>`;
            }).join("")}
          </div>`}
        </div>`;
      }).join("");

    for (const hdr of tree.querySelectorAll(".host-tree-hdr[data-toggle-host]")) {
      hdr.addEventListener("click", () => {
        const h = hdr.getAttribute("data-toggle-host");
        if (state.collapsedHosts.has(h)) state.collapsedHosts.delete(h);
        else state.collapsedHosts.add(h);
        renderSidebar();
      });
    }
    for (const card of tree.querySelectorAll(".run-tree-item[data-card-uid]")) {
      card.addEventListener("click", (e) => {
        if (e.target.closest("input, button")) return;
        state.primaryUid = card.getAttribute("data-card-uid");
        if (state.activeTab === "fleet") state.activeTab = "overview";
        setDrawerOpen(false);
        syncHashFromState();
        renderAll();
      });
    }
    for (const chk of tree.querySelectorAll(".run-sel-chk[data-sel-uid]")) {
      chk.addEventListener("change", () => {
        const ds = state.datasets.find((d) => d.uid === chk.getAttribute("data-sel-uid"));
        if (ds) ds.selected = chk.checked;
        renderCurrentTab();
      });
    }
    for (const btn of tree.querySelectorAll(".run-del-btn[data-del-uid]")) {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const uid = btn.getAttribute("data-del-uid");
        state.datasets = state.datasets.filter((d) => d.uid !== uid);
        state.compareUids.delete(uid);
        if (state.primaryUid === uid) state.primaryUid = null;
        renderAll();
      });
    }
  }

  function renderContextBar() {
    const bar = document.getElementById("context-bar");
    if (!bar) return;
    const pageInfo = PAGES.find((p) => p.id === state.activeTab) || PAGES[0];
    const primary = getPrimaryDataset();
    const kind = primary ? classifyRunKind(primary) : null;
    const isSingleRunTab = state.activeTab === "overview" || state.activeTab === "curves" || state.activeTab === "battery";
    const runChoices = getFilteredDatasets().slice().sort((a, b) => {
      const hc = String(a.meta.hostname).localeCompare(String(b.meta.hostname));
      return hc !== 0 ? hc : String(b.meta.timestamp).localeCompare(String(a.meta.timestamp));
    });

    bar.innerHTML = `
      <div class="min-w-0">
        <div class="flex flex-wrap items-center gap-2">
          <h2 class="text-sm sm:text-base font-semibold text-[var(--foreground)]">${esc(pageInfo.label)}</h2>
          ${primary && isSingleRunTab ? `<span class="text-xs px-2 py-0.5 rounded-full bg-[var(--secondary)] border border-[var(--card-border)] text-[var(--foreground)]">${esc(primary.meta.hostname)} · ${esc(kind.badge)} · ${esc(primary.powerSrc)} · ${esc(shortTime(primary.meta.timestamp))}</span>` : ""}
        </div>
        <p class="text-xs text-[var(--muted-foreground)] mt-0.5">${esc(pageInfo.desc)}</p>
      </div>
      <div class="flex flex-wrap items-center gap-2 w-full sm:w-auto min-w-0 max-w-full">
        ${isSingleRunTab && runChoices.length ? `
          <label class="inline-flex items-center gap-1.5 text-xs min-w-0 max-w-full flex-1 sm:flex-initial">
            <span class="text-[var(--muted-foreground)] hidden sm:inline">Run:</span>
            <select id="ctx-run-select" class="text-xs px-2.5 py-1 rounded-lg bg-[var(--secondary)] text-[var(--foreground)] border border-[var(--border)] w-full sm:w-auto max-w-full sm:max-w-[260px] min-w-0">
              ${runChoices.map((d) => `<option value="${esc(d.uid)}" ${primary && primary.uid === d.uid ? "selected" : ""}>${esc(d.meta.hostname)} · ${esc(classifyRunKind(d).badge)} · ${esc(d.powerSrc)} · ${esc(shortTime(d.meta.timestamp))}</option>`).join("")}
            </select>
          </label>
        ` : ""}
        ${primary && isSingleRunTab ? `<button type="button" id="ctx-soc-toggle" class="text-xs px-2.5 py-1 rounded-lg bg-[var(--secondary)] border border-[var(--border)] hover:border-[var(--primary)]" title="Override APU SoC vs Discrete GPU model for this run">${primary.meta.gpu_is_soc ? "Model: APU SoC" : "Model: dGPU Additive"}</button>` : ""}
      </div>
    `;

    const runSel = document.getElementById("ctx-run-select");
    if (runSel) {
      runSel.addEventListener("change", (e) => {
        state.primaryUid = e.target.value;
        syncHashFromState();
        renderAll();
      });
    }
    const socBtn = document.getElementById("ctx-soc-toggle");
    if (socBtn && primary) {
      socBtn.addEventListener("click", () => {
        primary.meta.gpu_is_soc = !primary.meta.gpu_is_soc;
        primary.meta.gpu_is_soc_manual = true;
        primary.meta.gpu_is_soc_confidence = "manual";
        primary.meta.gpu_is_soc_reason = primary.meta.gpu_is_soc
          ? "Manual override: APU SoC (PPT not added)"
          : "Manual override: Discrete GPU (PPT added to RAPL)";
        recomputeDerived(primary);
        renderAll();
      });
    }
  }

  function renderCurrentTab() {
    const root = document.getElementById("view-root");
    if (!root) return;
    hideTooltip();
    hideTermPopover();
    if (state.activeTab === "fleet") renderFleetPage(root);
    else if (state.activeTab === "overview") renderOverview(root);
    else if (state.activeTab === "curves") renderCurves(root);
    else if (state.activeTab === "spectrum") renderSpectrumPage(root);
    else if (state.activeTab === "gpu") renderGpuIdlePage(root);
    else if (state.activeTab === "battery") renderBatterySim(root);
    else if (state.activeTab === "compare") renderCompare(root);
  }

  function renderAll() {
    renderSidebar();
    renderContextBar();
    renderCurrentTab();
  }

  function ingestFileList(fileList) {
    const files = Array.from(fileList || []).filter((f) => f.name.endsWith(".json") || f.type === "application/json");
    if (!files.length) return;
    Promise.all(files.map((file) => file.text().then((txt) => {
      const raw = JSON.parse(txt);
      return hydrateDataset(raw, file.name, false);
    }))).then((loaded) => {
      for (const ds of loaded) {
        const existingIdx = state.datasets.findIndex((d) => d.uid === ds.uid);
        if (existingIdx >= 0) state.datasets[existingIdx] = ds;
        else state.datasets.push(ds);
        state.primaryUid = ds.uid;
        state.compareUids.add(ds.uid);
      }
      reconcileHostGpuModels(state.datasets);
      if (state.activeTab === "fleet" && loaded.length === 1) state.activeTab = "overview";
      syncHashFromState();
      renderAll();
    }).catch((err) => {
      alert("Failed to load benchmark JSON: " + err.message);
    });
  }

  function init() {
    const preEl = document.getElementById("preloaded-data");
    if (preEl && preEl.textContent.trim()) {
      try {
        const arr = JSON.parse(preEl.textContent);
        if (Array.isArray(arr)) {
          for (const item of arr) {
            state.datasets.push(hydrateDataset(item, item.filename || "preloaded.json", true));
          }
          reconcileHostGpuModels(state.datasets);
        }
      } catch (e) {
        console.error("Failed to parse preloaded datasets", e);
      }
    }

    if (state.datasets.length) {
      const last = state.datasets[state.datasets.length - 1];
      const isCpuSweep = (d) => classifyRunKind(d).kind === "cpu-sweep";
      const archCpu = state.datasets.filter((d) => d.meta.hostname === "Arch" && isCpuSweep(d));
      const anyCpu = state.datasets.filter(isCpuSweep);
      const initPrimary = archCpu.length ? archCpu[archCpu.length - 1] : (anyCpu.length ? anyCpu[anyCpu.length - 1] : last);
      state.primaryUid = initPrimary.uid;

      const latestPerHost = new Map();
      for (const d of state.datasets.filter(isCpuSweep)) {
        latestPerHost.set(d.meta.hostname, d);
      }
      if (latestPerHost.size >= 2) {
        for (const d of latestPerHost.values()) state.compareUids.add(d.uid);
      } else {
        for (const d of state.datasets.filter((x) => x.meta.hostname === initPrimary.meta.hostname)) {
          state.compareUids.add(d.uid);
        }
      }
    }

    applyHashToState();
    setDrawerOpen(false);

    const sidebarToggle = document.getElementById("sidebar-toggle-btn");
    const sidebarClose = document.getElementById("sidebar-close-btn");
    const sidebarBackdrop = document.getElementById("sidebar-backdrop");
    if (sidebarToggle) sidebarToggle.addEventListener("click", () => setDrawerOpen(!state.drawerOpen));
    if (sidebarClose) sidebarClose.addEventListener("click", () => setDrawerOpen(false));
    if (sidebarBackdrop) sidebarBackdrop.addEventListener("click", () => setDrawerOpen(false));

    const fileInput = document.getElementById("file-input");
    if (fileInput) {
      fileInput.addEventListener("change", (e) => {
        ingestFileList(e.target.files);
        e.target.value = "";
      });
    }

    const dropBtn = document.getElementById("toggle-dropzone-btn");
    const dropPanel = document.getElementById("dropzone-panel");
    if (dropBtn && dropPanel) {
      dropBtn.addEventListener("click", () => dropPanel.classList.toggle("hidden"));
    }

    const gBtn = document.getElementById("glossary-btn");
    const gClose = document.getElementById("glossary-close-btn");
    const gBackdrop = document.getElementById("glossary-backdrop");
    const gSearch = document.getElementById("glossary-search");
    if (gBtn) gBtn.addEventListener("click", () => openGlossary(null));
    if (gClose) gClose.addEventListener("click", closeGlossary);
    if (gBackdrop) gBackdrop.addEventListener("click", closeGlossary);
    if (gSearch) {
      gSearch.addEventListener("input", (e) => {
        state.glossaryQuery = e.target.value;
        state.glossaryFocusKey = null;
        renderGlossaryList();
      });
    }
    const popEl = getTermPopoverEl();
    if (popEl) {
      popEl.addEventListener("pointerenter", (e) => {
        if (e.pointerType !== "mouse") return;
        if (termHoverHideTimer) {
          clearTimeout(termHoverHideTimer);
          termHoverHideTimer = null;
        }
      });
      popEl.addEventListener("pointerleave", (e) => {
        if (e.pointerType !== "mouse" || activeTermPinned) return;
        termHoverHideTimer = setTimeout(hideTermPopover, 160);
      });
    }
    document.addEventListener("click", (e) => {
      const pop = getTermPopoverEl();
      if (pop && !pop.classList.contains("hidden") && !e.target.closest("#term-popover, .term-chip")) {
        hideTermPopover();
      }
      const tip = getTooltipEl();
      if (tip && !tip.classList.contains("hidden") && !e.target.closest("[data-tip]")) {
        hideTooltip();
      }
    });
    window.addEventListener("resize", hideTermPopover);
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        hideTermPopover();
        hideTooltip();
        closeGlossary();
        setDrawerOpen(false);
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = document.activeElement && document.activeElement.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      const modal = document.getElementById("glossary-modal");
      if (modal && !modal.classList.contains("hidden")) return;
      if (e.key === "[" || (e.key && e.key.toLowerCase() === "b")) {
        setDrawerOpen(!state.drawerOpen);
      }
    });
    window.addEventListener("hashchange", () => {
      applyHashToState();
      renderAll();
    });

    const overlay = document.getElementById("page-drop-overlay");
    let dragDepth = 0;
    window.addEventListener("dragenter", (e) => {
      e.preventDefault();
      dragDepth++;
      if (overlay) overlay.classList.remove("hidden");
    });
    window.addEventListener("dragover", (e) => e.preventDefault());
    window.addEventListener("dragleave", () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0 && overlay) overlay.classList.add("hidden");
    });
    window.addEventListener("drop", (e) => {
      e.preventDefault();
      dragDepth = 0;
      if (overlay) overlay.classList.add("hidden");
      if (e.dataTransfer && e.dataTransfer.files) ingestFileList(e.dataTransfer.files);
    });

    const themeBtn = document.getElementById("theme-toggle-btn");
    if (themeBtn) {
      themeBtn.addEventListener("click", () => {
        const htmlEl = document.documentElement;
        const isDark = htmlEl.getAttribute("data-theme") === "dark" ||
          (!htmlEl.getAttribute("data-theme") && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
        htmlEl.setAttribute("data-theme", isDark ? "light" : "dark");
      });
    }

    window.addEventListener("themechange", renderCurrentTab);

    if (document.getElementById("view-root")) {
      renderAll();
    }
  }

  if (typeof globalThis !== "undefined") {
    globalThis.__PST_DASHBOARD__ = {
      hydrateDataset,
      recomputeDerived,
      reconcileHostGpuModels,
      computeAnomalies,
      computeInsights,
      classifyRunKind,
      computeHostVerdict,
      computeFleetSummary,
      computeHostSpectrum,
      computeAcBatComparison,
      computeTuningAdvice,
      filterRawRuns,
      groupPoints,
      median,
      GLOSSARY_TERMS
    };
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
    else init();
  }
})();
