"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const TESTS_DIR = __dirname;
const ANALYTICS_DIR = path.resolve(TESTS_DIR, "..");
const APP_JS_PATH = path.join(ANALYTICS_DIR, "static", "app.js");
const DASHBOARD_HTML_PATH = path.join(ANALYTICS_DIR, "dashboard.html");

function runJsInVm(jsCode, filename) {
  new vm.Script(jsCode, { filename });
  const ctx = {
    globalThis: {},
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    JSON
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(jsCode, ctx);
  assert(ctx.__PST_DASHBOARD__, `Missing __PST_DASHBOARD__ export in ${filename}`);
  return ctx.__PST_DASHBOARD__;
}

function testSyntheticAppJs() {
  const appJs = fs.readFileSync(APP_JS_PATH, "utf8");
  const api = runJsInVm(appJs, APP_JS_PATH);

  const syntheticRaw = {
    meta: {
      timestamp: "2026-12-04T11:00:00+01:00",
      hostname: "Arch-Test",
      kernel: "7.3.6-zen",
      cpu_count: 16,
      ac_online: true,
      gpu_power_sensors: { card0: { label: "PPT" } },
      args: { mode: "ab", reps: 1, profiles: ["power-saver", "performance"] }
    },
    calibration: { rate_units_per_s: 10000, work_units: 10000, burst_units: 100 },
    cells: [
      { rep: 0, profile: "power-saver", condition: "on", settled: true },
      { rep: 0, profile: "power-saver", condition: "off", settled: true },
      { rep: 0, profile: "balanced", condition: "on", settled: true },
      { rep: 0, profile: "performance", condition: "on", settled: true }
    ],
    runs: [
      {
        rep: 0, profile: "power-saver", condition: "on", workload: "idle",
        elapsed_s: 30, rapl_j: 90, rapl_avg_w: 3.0, amdgpu_avg_w_total: 3.1,
        state_before: { scaling_max_freq: ["1200000"], boost: ["0"] },
        state_after: { scaling_max_freq: ["1200000"], boost: ["0"] }
      },
      {
        rep: 0, profile: "power-saver", condition: "on", workload: "st",
        elapsed_s: 15, duration_s: 15, workers: 1, units_per_worker: 10000,
        rapl_j: 150, rapl_avg_w: 10.0, amdgpu_avg_w_total: 9.8,
        state_before: { scaling_max_freq: ["1200000"], boost: ["0"] },
        state_after: { scaling_max_freq: ["1200000"], boost: ["0"] }
      },
      {
        rep: 0, profile: "power-saver", condition: "off", workload: "st",
        elapsed_s: 5, duration_s: 5, workers: 1, units_per_worker: 10000,
        rapl_j: 75, rapl_avg_w: 15.0, amdgpu_avg_w_total: 14.5,
        state_before: { scaling_max_freq: ["4000000"], boost: ["1"] },
        state_after: { scaling_max_freq: ["4000000"], boost: ["1"] }
      },
      {
        rep: 0, profile: "balanced", condition: "on", workload: "st",
        elapsed_s: 9, duration_s: 9, workers: 1, units_per_worker: 10000,
        rapl_j: 110, rapl_avg_w: 12.2, amdgpu_avg_w_total: 11.8,
        state_before: { scaling_max_freq: ["2200000"], boost: ["0"] },
        state_after: { scaling_max_freq: ["2200000"], boost: ["0"] }
      },
      {
        rep: 0, profile: "power-saver", condition: "on", workload: "mt",
        elapsed_s: 10, duration_s: 10, workers: 16, units_per_worker: 10000,
        rapl_j: 200, rapl_avg_w: 20.0, amdgpu_avg_w_total: 19.0,
        state_before: { scaling_max_freq: ["1200000"], boost: ["0"] },
        state_after: { scaling_max_freq: ["1200000"], boost: ["0"] }
      },
      {
        rep: 0, profile: "performance", condition: "on", workload: "mt",
        elapsed_s: 6, duration_s: 6, workers: 16, units_per_worker: 10000,
        rapl_j: 260, rapl_avg_w: 43.3, amdgpu_avg_w_total: 39.0,
        state_before: { scaling_max_freq: ["4000000"], boost: ["1"] },
        state_after: { scaling_max_freq: ["4000000"], boost: ["1"] }
      }
    ],
    warnings: []
  };

  const ds = api.hydrateDataset(syntheticRaw, "benchmark-Arch-Test-synthetic.json", false);
  assert.strictEqual(ds.meta.gpu_is_soc, true);
  assert.strictEqual(api.groupPoints(ds, "st").length, 3);

  const insights = api.computeInsights(ds);
  assert(insights.some((x) => x.title.includes("Race-to-idle")), "Expected Race-to-idle insight");
  assert(insights.some((x) => x.title.includes("scale inversion")), "Expected scale inversion insight");

  const dgpuRaw = {
    meta: {
      timestamp: "2026-12-04T11:10:00+01:00",
      hostname: "garuda-test",
      args: { mode: "ab", reps: 2 }
    },
    calibration: { rate_units_per_s: 10000, work_units: 10000, burst_units: 100 },
    cells: [],
    runs: [
      { rep: 0, profile: "balanced", condition: "tuner_on", workload: "idle", elapsed_s: 30, rapl_j: 600, rapl_avg_w: 20, amdgpu_avg_w_total: 28 },
      { rep: 1, profile: "balanced", condition: "tuner_off", workload: "idle", elapsed_s: 30, rapl_j: 600, rapl_avg_w: 20, amdgpu_avg_w_total: 52 },
      { rep: 0, profile: "balanced", condition: "tuner_on", workload: "mt", elapsed_s: 10, rapl_j: 800, rapl_avg_w: 80, amdgpu_avg_w_total: 28.5 }
    ],
    warnings: []
  };
  const dgpuDs = api.hydrateDataset(dgpuRaw, "benchmark-garuda-test.json", false);
  assert.strictEqual(dgpuDs.meta.gpu_is_soc, false);
  assert(dgpuDs.anomalies.some((a) => a.code === "gpu_regime_shift"), "Expected gpu_regime_shift anomaly");

  const gpuSweepRaw = {
    meta: {
      timestamp: "2026-12-04T12:55:00+01:00",
      hostname: "Arch-Test",
      gpu_power_sensors: { card1: { label: "PPT" } },
      args: { mode: "sweep" }
    },
    calibration: { rate_units_per_s: 10000, work_units: 10000, burst_units: 100 },
    cells: [],
    runs: [
      { rep: 0, profile: "power-saver", condition: "base+gpu:auto", workload: "idle", elapsed_s: 30, rapl_avg_w: 1.19, amdgpu_avg_w_total: 4.70 },
      { rep: 0, profile: "power-saver", condition: "base+gpu:auto", workload: "burst", elapsed_s: 15, rapl_avg_w: 4.08, amdgpu_avg_w_total: 5.36 }
    ],
    warnings: []
  };
  const gpuSweepDs = api.hydrateDataset(gpuSweepRaw, "laptop/gpu-sweep.json", false);
  assert.strictEqual(gpuSweepDs.meta.gpu_is_soc, true);

  const manualDs = api.hydrateDataset(gpuSweepRaw, "laptop/manual.json", false);
  manualDs.meta.gpu_is_soc = false;
  manualDs.meta.gpu_is_soc_manual = true;
  manualDs.meta.gpu_is_soc_confidence = "manual";

  api.reconcileHostGpuModels([ds, gpuSweepDs, manualDs]);
  assert.strictEqual(gpuSweepDs.meta.gpu_is_soc_confidence, "inherited");
  assert.strictEqual(gpuSweepDs.meta.gpu_is_soc, true);
  assert.strictEqual(gpuSweepDs.runs[0].total_w, 1.19);
  assert.strictEqual(manualDs.meta.gpu_is_soc, false);

  assert.strictEqual(api.classifyRunKind(ds).kind, "ab");
  assert.strictEqual(api.classifyRunKind(gpuSweepDs).kind, "gpu-sweep");
  assert(Array.isArray(api.GLOSSARY_TERMS) && api.GLOSSARY_TERMS.length >= 15, "Expected rich glossary terms");
  for (const key of ["rapl", "ppt", "edp", "pareto", "race_to_idle", "p95", "p_ext"]) {
    assert(api.GLOSSARY_TERMS.some((g) => g.key === key), `Missing glossary key: ${key}`);
  }

  const fleet = api.computeFleetSummary([ds, gpuSweepDs, dgpuDs]);
  assert.strictEqual(fleet.length, 2, "Expected 2 distinct hosts in synthetic fleet");
  const archVerdict = fleet.find((f) => f.hostname === "Arch-Test");
  assert(archVerdict && archVerdict.stAnalysis && archVerdict.gpuAnalysis, "Expected complete Arch synthetic verdict");

  const lagRaw = {
    meta: { timestamp: "2026-12-04T17:00:00+01:00", hostname: "Arch", args: { mode: "sweep" } },
    calibration: { rate_units_per_s: 10000, work_units: 10000, burst_units: 100 },
    cells: [],
    runs: [{ rep: 0, profile: "balanced", condition: "boost", workload: "mt", elapsed_s: 5, rapl_j: 200, bat_j: 150 }],
    warnings: []
  };
  const lagDs = api.hydrateDataset(lagRaw, "lag-test.json", false);
  assert.strictEqual(lagDs.runs[0].bat_j, null, "Expected EC-lagged bat_j to be omitted");
  assert(lagDs.warnings.some((w) => w.includes("Battery EC lag")), "Expected EC lag warning");

  const stMtApuRaw = {
    meta: { timestamp: "2026-12-05T10:00:00+01:00", hostname: "Arch-StMt", args: { mode: "sweep" } },
    calibration: { rate_units_per_s: 10000, work_units: 10000, burst_units: 100 },
    cells: [],
    runs: [
      { rep: 0, profile: "performance", condition: "4600000", workload: "st", elapsed_s: 5, rapl_j: 75, rapl_avg_w: 15.0, amdgpu_avg_w_total: 16.0 },
      { rep: 0, profile: "performance", condition: "4600000", workload: "mt", elapsed_s: 5, rapl_j: 175, rapl_avg_w: 35.0, amdgpu_avg_w_total: 36.0 }
    ],
    warnings: []
  };
  const stMtApuDs = api.hydrateDataset(stMtApuRaw, "st-mt-apu.json", false);
  assert.strictEqual(stMtApuDs.meta.gpu_is_soc, true, "Expected st,mt-only APU sweep to be classified as SoC");
  assert.strictEqual(stMtApuDs.meta.gpu_is_soc_confidence, "high");
  assert.strictEqual(stMtApuDs.runs[1].total_w, stMtApuDs.runs[1].rapl_w, "Expected APU total_w to equal rapl_w");

  const stMtDgpuRaw = {
    meta: { timestamp: "2026-12-05T10:05:00+01:00", hostname: "Garuda-StMt", args: { mode: "sweep" } },
    calibration: { rate_units_per_s: 10000, work_units: 10000, burst_units: 100 },
    cells: [],
    runs: [
      { rep: 0, profile: "performance", condition: "4200000", workload: "st", elapsed_s: 5, rapl_j: 150, rapl_avg_w: 30.0, amdgpu_avg_w_total: 25.0 },
      { rep: 0, profile: "performance", condition: "4200000", workload: "mt", elapsed_s: 5, rapl_j: 325, rapl_avg_w: 65.0, amdgpu_avg_w_total: 26.0 }
    ],
    warnings: []
  };
  const stMtDgpuDs = api.hydrateDataset(stMtDgpuRaw, "st-mt-dgpu.json", false);
  assert.strictEqual(stMtDgpuDs.meta.gpu_is_soc, false, "Expected st,mt-only discrete GPU sweep to be classified as dGPU");
  assert.strictEqual(stMtDgpuDs.meta.gpu_is_soc_confidence, "high");
  assert(stMtDgpuDs.runs[1].total_w > stMtDgpuDs.runs[1].rapl_w, "Expected dGPU total_w to add gpu_w to rapl_w");
}

function testBuiltDashboardHtml() {
  if (!fs.existsSync(DASHBOARD_HTML_PATH)) {
    return;
  }
  const html = fs.readFileSync(DASHBOARD_HTML_PATH, "utf8");
  assert(/data-generated-at="[^"]+"/.test(html), "Missing data-generated-at attribute on <html>");
  assert(/<meta\s+name="generated-at"\s+content="[^"]+"\s*\/?>/.test(html), "Missing generated-at meta tag");
  assert(html.includes('id="generated-at-badge"'), "Missing generated-at badge element");
  assert(html.includes('id="sidebar"'), "Missing sidebar container");
  assert(html.includes('id="nav-pages"'), "Missing nav-pages container");
  assert(html.includes('id="run-tree"'), "Missing hierarchical run-tree container");
  assert(html.includes('id="glossary-modal"'), "Missing glossary modal");

  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert(scripts.length >= 1, "Expected inline app script in dashboard.html");
  const api = runJsInVm(scripts[scripts.length - 1], DASHBOARD_HTML_PATH);

  const preMatch = html.match(/<script id="preloaded-data" type="application\/json">([\s\S]*?)<\/script>/);
  assert(preMatch, "Missing preloaded-data script block in dashboard.html");
  const preloaded = JSON.parse(preMatch[1]);
  const hydrated = preloaded.map((item) => api.hydrateDataset(item, item.filename, true));
  api.reconcileHostGpuModels(hydrated);
  assert(hydrated.length >= 14, `Expected >=14 preloaded datasets, found ${hydrated.length}`);

  const byName = new Map(hydrated.map((d) => [d.filename, d]));
  const expected = [
    ["20261204-074818-Arch-ab.json", "Arch", true, "ab"],
    ["20261204-100009-garuda-ab.json", "garuda", false, "ab"],
    ["20261204-111923-fabo-um690-cpu-sweep.json", "fabo-um690", true, "cpu-sweep"],
    ["20261204-111933-garuda-cpu-sweep.json", "garuda", false, "cpu-sweep"],
    ["20261204-115035-fabo-um690-gpu-sweep.json", "fabo-um690", true, "gpu-sweep"],
    ["20261204-115205-garuda-gpu-sweep.json", "garuda", false, "gpu-sweep"],
    ["20261204-122612-Arch-cpu-sweep.json", "Arch", true, "cpu-sweep"],
    ["20261204-125511-Arch-gpu-sweep.json", "Arch", true, "gpu-sweep"],
    ["20261204-134804-fabo-um690-cpu-sweep.json", "fabo-um690", true, "cpu-sweep"],
    ["20261204-140543-Arch-cpu-sweep.json", "Arch", true, "cpu-sweep"],
    ["20261204-141854-fabo-um690-gpu-sweep.json", "fabo-um690", true, "gpu-sweep"],
    ["20261204-143106-garuda-cpu-sweep.json", "garuda", false, "cpu-sweep"],
    ["20261204-145918-garuda-gpu-sweep.json", "garuda", false, "gpu-sweep"],
    ["20261204-160819-Arch-cpu-sweep.json", "Arch", true, "cpu-sweep"],
    ["20261204-165316-fabo-um690-cpu-sweep.json", "fabo-um690", true, "cpu-sweep"]
  ];
  for (const [fn, host, isSoc, kind] of expected) {
    const ds = byName.get(fn);
    assert(ds, `Missing dataset ${fn} in dashboard.html`);
    assert.strictEqual(ds.meta.hostname, host, `Wrong hostname for ${fn}`);
    assert.strictEqual(ds.meta.gpu_is_soc, isSoc, `Wrong gpu_is_soc for ${fn}`);
    assert.strictEqual(api.classifyRunKind(ds).kind, kind, `Wrong run kind for ${fn}`);
  }

  const fleet = api.computeFleetSummary(hydrated);
  assert.strictEqual(fleet.length, 3, `Expected 3 hosts in fleet summary, got ${fleet.length}`);
  for (const v of fleet) {
    assert(v.stAnalysis && v.stAnalysis.sweet, `Missing ST sweet spot for ${v.hostname}`);
    assert(v.mtAnalysis && v.mtAnalysis.sweet, `Missing MT sweet spot for ${v.hostname}`);
    assert(v.gpuAnalysis && v.gpuAnalysis.verdictTitle, `Missing GPU verdict for ${v.hostname}`);
  }

  const garuda = byName.get("20261204-100009-garuda-ab.json");
  assert(garuda.anomalies.some((a) => a.code === "gpu_regime_shift"), "Expected gpu_regime_shift on Garuda Dec 4");

  assert(html.includes("audit-accordion"), "Missing audit-accordion markup in dashboard.html");
  assert(html.includes("audit-expand-all"), "Missing audit-expand-all control in dashboard.html");
  assert(html.includes("Spectrum &amp; Tuning") || html.includes("Spectrum & Tuning"), "Missing Spectrum & Tuning page");

  for (const host of ["Arch", "fabo-um690", "garuda"]) {
    const spec = api.computeHostSpectrum(hydrated, host, { workload: "st" });
    assert(spec.points.length >= 7, `Expected >=7 stitched cap points for ${host}, got ${spec.points.length}`);
    assert(spec.points.every((p) => p.tempStart != null && p.tempMax != null && p.tempDelta != null), `Missing thermal delta on ${host}`);
    assert(spec.points.some((p) => p.fPeak != null), `Missing fPeak on ${host}`);
  }

  const archCmp = api.computeAcBatComparison(hydrated, "Arch", "st");
  assert.strictEqual(archCmp.available, true, "Expected AC vs BAT comparison available for Arch");
  assert(archCmp.paired.some((r) => r.ac && r.bat), "Expected paired AC/BAT caps for Arch");

  const garudaCmp = api.computeAcBatComparison(hydrated, "garuda", "st");
  assert.strictEqual(garudaCmp.available, false, "Expected AC vs BAT unavailable for garuda");

  const garudaAdv = api.computeTuningAdvice(hydrated, "garuda");
  assert.strictEqual(garudaAdv.gpu.powerSaver, "low", "Expected GPU DPM low for garuda");
  for (const key of ["LIMIT_FREQ_POWER_SAVER=", "LIMIT_FREQ_BALANCED=", "LIMIT_FREQ_PERFORMANCE=", "DISABLE_BOOST_POWER_SAVER=yes", "GPU_PERF_LEVEL_POWER_SAVER=low"]) {
    assert(garudaAdv.confText.includes(key), `Expected ${key} in garuda confText`);
  }

  const archAdv = api.computeTuningAdvice(hydrated, "Arch");
  assert.strictEqual(archAdv.gpu.powerSaver, "none", "Expected GPU DPM none for Arch");

  const archBatRows = api.filterRawRuns(hydrated, { host: "Arch", power: "BAT", hotOnly: false });
  assert(archBatRows.length > 0 && archBatRows.every((x) => x.ds.meta.hostname === "Arch" && x.ds.powerSrc === "BAT"), "Expected only Arch BAT rows");

  const allRows = api.filterRawRuns(hydrated, { hotOnly: false });
  const expectedHotRows = allRows.filter((x) => x.r.tmax != null && x.r.tmax >= 75);
  const hotRows = api.filterRawRuns(hydrated, { hotOnly: true });
  assert.strictEqual(hotRows.length, expectedHotRows.length, `Expected ${expectedHotRows.length} hot rows (tmax >= 75), got ${hotRows.length}`);
  assert(hotRows.length >= 15, `Expected at least 15 hot rows (tmax >= 75), got ${hotRows.length}`);
  assert(hotRows.every((x) => x.r.tmax >= 75), "Expected tmax >= 75 for all hotRows");

  const boostMtRows = api.filterRawRuns(hydrated, { boost: "1", workload: "mt" });
  assert(boostMtRows.length > 0 && boostMtRows.every((x) => x.r.boost === 1 && x.r.workload === "mt"), "Expected boost=1 MT rows");

  for (const token of [
    "ctrl-audit-host", "ctrl-raw-host", "ctrl-raw-hot", "ctrl-raw-reset",
    "data-spec-toggle", "data-spec-card",
    "sidebar-backdrop", "sidebar-close-btn", "ctx-run-select",
    "table-scroll", "data-table",
    'data-panel-key="fleet_kpis"', 'data-panel-key="fleet_hosts"', 'data-panel-key="ov_table"',
    'data-panel-key="curves_pareto"', 'data-panel-key="curves_cap"', 'data-panel-key="curves_edp"',
    'data-panel-key="bat_chart"',
    'data-panel-key="cmp_selector"', 'data-panel-key="cmp_bars"', 'data-panel-key="cmp_strip"',
    "data-collapse-toggle", "data-panel-pill",
    'id="term-popover"', "term-popover-glossary", "showTermPopover"
  ]) {
    assert(html.includes(token), `Missing UI control token ${token} in dashboard.html`);
  }

  const navMatch = html.match(/<nav\b[^>]*id="nav-pages"[^>]*>/);
  assert(navMatch, "Missing #nav-pages in dashboard.html");
  assert(navMatch[0].includes("flex-wrap"), "#nav-pages must wrap on narrow/mobile screens");
  assert(!navMatch[0].includes("no-scrollbar") && !navMatch[0].includes("overflow-x-auto"), "#nav-pages must not clip tabs horizontally");

  const appJsSrc = fs.readFileSync(path.join(__dirname, "..", "static", "app.js"), "utf8");
  for (const [label, src] of [["app.js", appJsSrc], ["dashboard.html", html]]) {
    const summaries = src.match(/<summary\b[\s\S]*?<\/summary>/gi) || [];
    assert(summaries.length > 0, `Expected <summary> elements in ${label}`);
    for (const s of summaries) {
      assert(!/<(?:button|select|input|label|a)\b|termBadge\s*\(/i.test(s), `Interactive element inside <summary> in ${label}: ${s.slice(0, 140)}`);
    }
    const collapseBtns = src.match(/<button\b[^>]*data-collapse-toggle[\s\S]*?<\/button>/gi) || [];
    assert(collapseBtns.length > 0, `Expected data-collapse-toggle buttons in ${label}`);
    for (const b of collapseBtns) {
      assert(!/termBadge\s*\(/i.test(b), `Nested termBadge inside collapse button in ${label}: ${b.slice(0, 140)}`);
    }
  }
}

testSyntheticAppJs();
testBuiltDashboardHtml();
console.log("ANALYTICS_APP_JS_TESTS_OK");
