// Generate results/current/demo-report.html from synthetic data so the redesign
// can be eyeballed in a browser without running a real bench. 7 models,
// 21 configs, varied levels / WDDM flags / power data so every section of
// the UI has something to render.
//
// Run: node tests/smoke/generate-demo-report.mjs
// Output: results/current/demo-report.html (inside the ignored results root).

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE     = dirname(fileURLToPath(import.meta.url));
const LAB_ROOT = dirname(dirname(HERE));
const TPL_PATH = join(LAB_ROOT, "templates", "reports", "v1", "template.html");
const OUT_DIR  = join(LAB_ROOT, "results", "current");
const OUT_PATH = join(OUT_DIR, "demo-report.html");

const tpl = await readFile(TPL_PATH, "utf8");

// Pseudo-randomish but reproducible. Each model gets 3 configs spanning
// the ctx axis; power/temp/util are filled for most rows so the
// efficiency scorer has data to work with, but two rows leave them null
// to exercise the speed-fallback branch.
const MODELS = [
  { m:"Qwen3.5-2B-Q8",  s:"Qwen3.5",  v:"Q8_0",  level:"middle", sweep:"context", vramBase:2400, tps:55  },
  { m:"Gemma-4-E4B-Q4", s:"Gemma",    v:"Q4_K_M",level:"middle", sweep:"context", vramBase:3100, tps:48  },
  { m:"Phi-3.5-mini",   s:"Phi",      v:"Q5_K_M",level:"low",    sweep:"context", vramBase:2700, tps:62  },
  { m:"Qwen3.5-9B-Q4",  s:"Qwen3.5",  v:"Q4_K_M",level:"high",   sweep:"moe-cpu", vramBase:6200, tps:28  },
  { m:"Gemma-4-E12B-Q4",s:"Gemma",    v:"Q4_K_M",level:"high",   sweep:"moe-cpu", vramBase:7300, tps:22  },
  { m:"Llama-3.2-3B",   s:"Llama",    v:"Q4_K_M",level:"low",    sweep:"context", vramBase:2200, tps:71  },
  { m:"Phi-2-2.7B",     s:"Phi",      v:"Q4_K_M",level:"low",    sweep:"context", vramBase:2000, tps:81  },
];
const CTXES = [16384, 32768, 65536];

const DATA = [];
let i = 0;
for (const md of MODELS) {
  for (const ctx of CTXES) {
    i++;
    const ctxRatio = ctx / 16384;
    const vram = Math.round(md.vramBase + 250 * Math.log2(ctxRatio + 1));
    const tps  = +(md.tps * (1 - 0.07 * Math.log2(ctxRatio + 1))).toFixed(2);
    // Last config of high-level models tips into WDDM paging for variety.
    const pages = (md.level === "high" && ctx === 65536);
    const shared = pages ? 1200 : 0;
    const fit = pages ? "not_fit" : (vram > 7000 ? "unknown" : "success");
    // Skip extended metrics on two rows to exercise the speed-fallback.
    // Keep them off the anchor model (i 4-6) so its radar shows every axis.
    const hasExt = !(i === 8 || i === 14);
    const baseline = 900;
    const label = `ctx_${ctx}_kv_q8_0`;
    const args = `--ctx-size ${ctx} --gpu-layers 99 --cache-type-k q8_0 --cache-type-v q8_0`;
    DATA.push({
      id: `T${String(i).padStart(3,"0")}_${md.m.replace(/[^\w]/g,"_")}_${label}`,
      label,
      model: md.m, series: md.s, variant: md.v, level: md.level, sweep: md.sweep,
      prompt_tps: tps * 6,
      eval_tps: tps,
      vram_peak_mib: vram + baseline,
      vram_total_peak_mib: vram + baseline,
      vram_baseline_mib: baseline,
      shared_peak_mib: shared,
      load_sec: 1.8 + Math.random() * 1.5,
      layers_offloaded: "32/32",
      fit_status: fit,
      fit_status_source: pages ? "llama.cpp" : "not-observed",
      fit_observation_delta: pages ? "projected_not_fit_but_observed_success" : null,
      wddm_vram_saturation: vram / 8192,
      wddm_flag_shared_pos: pages,
      extra_args: args,
      ok: true,
      time_total_sec: +(128 / tps + 80 / (tps * 6)).toFixed(2),
      headroom_mib: Math.max(0, 8192 - vram),
      ctx_size: ctx,
      kv_cache_mib: 50 * ctxRatio,
      ttft_sec:          hasExt ? +(0.3 + 0.02 * ctxRatio).toFixed(2) : null,
      ttfh_ms:           hasExt ? 8 : null,
      stream_open_ms:    hasExt ? 14 : null,
      client_ttft_ms:    hasExt ? Math.round(300 + 20 * ctxRatio) : null,
      server_prefill_ms: hasExt ? Math.round(250 + 18 * ctxRatio) : null,
      server_ttft_ms:    hasExt ? Math.round(280 + 20 * ctxRatio) : null,
      tpot_ms:           hasExt ? +(1000 / tps).toFixed(2) : null,
      itl_p95_ms:        hasExt ? +(1250 / tps).toFixed(2) : null,
      e2e_latency_ms:    hasExt ? Math.round(2200 + 80 * ctxRatio) : null,
      delivery_gap_p95_ms: hasExt ? +(1300 / tps).toFixed(2) : null,
      gpu_power_peak_w:  hasExt ? Math.round(120 + 18 * Math.log2(ctxRatio + 1)) : null,
      gpu_temp_peak_c:   hasExt ? 62 + Math.round(ctxRatio) : null,
      gpu_util_avg_pct:  hasExt ? 88 + Math.round(ctxRatio) : null,
      ram_used_peak_mib: hasExt ? Math.round(1000 + 200 * ctxRatio) : null,
      ram_baseline_mib:  hasExt ? 600 : null,
      runs: hasExt ? [{ run_index:1, telemetry:[
        { elapsed_ms:0, phase:"warmup", vram_total_mib:baseline, vram_run_mib:0, ram_used_mib:0, shared_mib:0, gpu_util_pct:2, cpu_util_pct:4 },
        { elapsed_ms:450, phase:"throughput", vram_total_mib:vram + baseline - 120, vram_run_mib:vram - 120, ram_used_mib:500, shared_mib:0, gpu_util_pct:94, cpu_util_pct:18 },
        { elapsed_ms:900, phase:"latency_prompt", event_index:0, event_kind:"prefill", prompt_processed:1024, prompt_total:4096, prompt_time_ms:70, vram_total_mib:vram + baseline, vram_run_mib:vram, ram_used_mib:700, shared_mib:shared, gpu_util_pct:96, cpu_util_pct:22 },
        { elapsed_ms:1010, phase:"latency_prompt", event_index:1, event_kind:"prefill", prompt_processed:4096, prompt_total:4096, prompt_time_ms:180, vram_total_mib:vram + baseline, vram_run_mib:vram, ram_used_mib:715, shared_mib:shared, gpu_util_pct:97, cpu_util_pct:20 },
        { elapsed_ms:1080, phase:"latency_reasoning", event_index:2, event_kind:"reasoning", server_predicted_n:1, server_predicted_ms:20, server_tps:null, delivery_gap_ms:null, vram_total_mib:vram + baseline, vram_run_mib:vram, ram_used_mib:720, shared_mib:shared, gpu_util_pct:97, cpu_util_pct:20 },
        { elapsed_ms:1120, phase:"latency_reasoning", event_index:3, event_kind:"reasoning", server_predicted_n:3, server_predicted_ms:55, server_tps:tps * 1.12, delivery_gap_ms:40, vram_total_mib:vram + baseline, vram_run_mib:vram, ram_used_mib:725, shared_mib:shared, gpu_util_pct:98, cpu_util_pct:20 },
        { elapsed_ms:1180, phase:"latency_answer", event_index:4, event_kind:"answer", server_predicted_n:6, server_predicted_ms:110, server_tps:tps * 0.96, delivery_gap_ms:60, vram_total_mib:vram + baseline, vram_run_mib:vram, ram_used_mib:730, shared_mib:shared, gpu_util_pct:98, cpu_util_pct:20 },
        { elapsed_ms:1260, phase:"latency_answer", event_index:5, event_kind:"answer", server_predicted_n:10, server_predicted_ms:190, server_tps:tps * 0.72, delivery_gap_ms:80, vram_total_mib:vram + baseline, vram_run_mib:vram, ram_used_mib:735, shared_mib:shared, gpu_util_pct:95, cpu_util_pct:23 }
      ]}] : [],
      model_path:        `D:\\models\\${md.m.toLowerCase()}.gguf`,
      mmproj_path:       null,
    });
  }
}

// Vanilla control, matched vanilla baselines, and prefill/KV-fill load curves
// for one context-primary model (anchor ctx = 65536), so the comparison radar
// and the load-curve chart have something to render in the demo. These mirror
// the planner's diagnostic rows and are excluded from winner selection.
const ANCHOR_MODEL = MODELS[1]; // Gemma-4-E4B-Q4
const ANCHOR_CTX = 65536;
const anchorBase = { model:ANCHOR_MODEL.m, series:ANCHOR_MODEL.s, variant:ANCHOR_MODEL.v,
  level:ANCHOR_MODEL.level, sweep:"context", ctx_size:ANCHOR_CTX, ok:true, fit_status:"success",
  vram_baseline_mib:900, layers_offloaded:"32/32", model_path:`D:\\models\\${ANCHOR_MODEL.m.toLowerCase()}.gguf`, mmproj_path:null };
const anchorVram = ANCHOR_MODEL.vramBase + 300;
// vanilla control: untuned llama.cpp defaults (auto parallel-4, 4096 ctx/slot).
DATA.push({ ...anchorBase, id:"V_gemma_vanilla", label:"vanilla_llama_cpp", control_kind:"vanilla",
  extra_args:"", prompt_tps:322, eval_tps:56.2, vram_peak_mib:anchorVram + 900, vram_total_peak_mib:anchorVram + 900,
  shared_peak_mib:0, gpu_power_peak_w:138, gpu_temp_peak_c:67, ram_used_peak_mib:1180, gpu_util_avg_pct:90,
  requested_context_size:null, requested_cache_type_k:null, requested_cache_type_v:null, requested_gpu_layers:null,
  effective_context_size:4096, effective_parallel_slots:4, effective_n_parallel:4, flash_attention_state:"auto" });
// matched vanilla probes: ctx-only, +parallel1, +parallel1+KV.
const probes = [
  ["_default", "--ctx-size 65536", 52.1, 308],
  ["_parallel1", "--ctx-size 65536 --parallel 1", 49.8, 300],
  ["_parallel1_kv=q8_0", "--ctx-size 65536 --parallel 1 --cache-type-k q8_0 --cache-type-v q8_0", 47.0, 296],
];
for (const [suffix, args, ev, pr] of probes) {
  DATA.push({ ...anchorBase, id:`VA_gemma${suffix}`, label:`llama_cpp_matched_ctx=${ANCHOR_CTX}${suffix}`,
    control_kind:"vanilla-matched", extra_args:args, prompt_tps:pr, eval_tps:ev,
    vram_peak_mib:anchorVram + 900, vram_total_peak_mib:anchorVram + 900, shared_peak_mib:0,
    gpu_power_peak_w:134, gpu_temp_peak_c:66, ram_used_peak_mib:1150,
    requested_context_size:ANCHOR_CTX, effective_context_size:ANCHOR_CTX,
    effective_parallel_slots:suffix === "_default" ? 4 : 1, flash_attention_state:"auto" });
}
// prefill + KV-fill load curves at the anchor config (shared label/args).
const calibrArgs = `--ctx-size ${ANCHOR_CTX} --gpu-layers 99 --cache-type-k q8_0 --cache-type-v q8_0`;
const calibrLabel = `ctx=${ANCHOR_CTX}_kv_q8_0`;
const prefillCurve = [[2048, 318], [16384, 286], [32768, 244], [49152, 205], [58982, 171]];
const kvCurve = [[16384, 46.8], [32768, 43.1], [49152, 38.4], [58982, 32.0]];
let wi = 0;
for (const [tok, pr] of prefillCurve) {
  DATA.push({ ...anchorBase, id:`W_gemma_prefill_${tok}`, label:calibrLabel, extra_args:calibrArgs,
    workload_kind:"prefill", prefill_target_tokens:tok, workload_prompt_tokens:tok,
    prompt_tps:pr, eval_tps:47 - wi, vram_peak_mib:anchorVram + 900 + wi * 40,
    vram_total_peak_mib:anchorVram + 900 + wi * 40, shared_peak_mib:0,
    gpu_power_peak_w:140, gpu_temp_peak_c:68, ram_used_peak_mib:1200 }); wi++;
}
for (const [tok, ev] of kvCurve) {
  DATA.push({ ...anchorBase, id:`W_gemma_kvfill_${tok}`, label:calibrLabel, extra_args:calibrArgs,
    workload_kind:"kv-fill", kv_fill_target_tokens:tok, kv_fill_cached_tokens:tok, workload_prompt_tokens:tok,
    prompt_tps:300, eval_tps:ev, vram_peak_mib:anchorVram + 1100, vram_total_peak_mib:anchorVram + 1100,
    shared_peak_mib:0, gpu_power_peak_w:142, gpu_temp_peak_c:69, ram_used_peak_mib:1240 });
}

const DEMO_SESSION = { id:"demo-session", startedAt:"2026-07-14T08:00:00.000Z" };
for (const row of DATA) {
  row.bench_session_id = DEMO_SESSION.id;
  row.bench_session_started_at = DEMO_SESSION.startedAt;
}
const POLICY = {
  status:"no-winner",
  reason:"incomplete_balanced_evidence",
  category:"best-balanced-config",
  session:{ bench_session_id:DEMO_SESSION.id, bench_session_started_at:DEMO_SESSION.startedAt },
  constraints:{
    evalFloorTps:7, evalFloorProfile:"chat", evalFloorProvenance:"demo",
    contextTokens:65536, contextProvenance:"demo", parallelism:1, parallelismProvenance:"demo",
    requiredWorkloads:[], rankingWorkloadId:"baseline",
  },
  constraintErrors:[], winner:null, candidates:[],
};
const WINNERS = [];

const CFG = {
  llama_server_exe: "C:\\Tools\\llama.cpp\\llama-server.exe",
  hardware: {
    gpu_name: "NVIDIA GeForce RTX 2070",
    vram_total_mib: 8192,
    gpu_compute_cap: "7.5",
    cpu_cores_physical: 6,
    cpu_threads_logical: 12,
    vram_budget_mib: 8006,
    vram_budget_source: "nvidia_fb_reserved",
    system_ram_total_mib: 32768,
  },
  wddm_detection: { shared_delta_confirm_mib: 500 },
};

await mkdir(OUT_DIR, { recursive: true });
const html = tpl
  .replace(/%%NOW%%/, new Date().toISOString().slice(0, 16).replace("T", " ") + " (demo)")
  .replace(/%%DATA%%/, JSON.stringify(DATA))
  .replace(/%%WINNERS%%/, JSON.stringify(WINNERS))
  .replace(/%%CFG%%/, JSON.stringify(CFG))
  .replace(/%%POLICY%%/, JSON.stringify(POLICY));

await writeFile(OUT_PATH, html, "utf8");
console.log(`wrote ${OUT_PATH} (${DATA.length} configs across ${MODELS.length} models)`);
