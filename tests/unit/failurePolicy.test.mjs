import test from "node:test";
import assert from "node:assert/strict";
import { classifyRuntimeFailure } from "../../dist/engine/bench/failurePolicy.js";

test("classifies quantized V / Flash Attention incompatibility as profile abandonment", () => {
  const failure = classifyRuntimeFailure({
    ok: false,
    ready: false,
    stderr: "quantized V cache was requested, but this requires Flash Attention",
  });
  assert.equal(failure?.cause, "incompatible_cache_profile");
  assert.equal(failure?.action, "abandon_profile");
  assert.equal(failure?.retryable, false);
});

test("retries transport failures and skips after the third attempt", () => {
  const first = classifyRuntimeFailure({
    ok: false,
    ready: true,
    error: "fetch failed",
    attempt: 1,
    maxAttempts: 3,
  });
  const third = classifyRuntimeFailure({
    ok: false,
    ready: true,
    error: "fetch failed",
    attempt: 3,
    maxAttempts: 3,
  });
  assert.equal(first?.cause, "transport_error");
  assert.equal(first?.action, "retry_same_config");
  assert.equal(third?.action, "skip_config_continue");
  assert.equal(third?.retry_exhausted, true);
});

test("retries a diagnostic timeout, then prunes larger targets after exhaustion", () => {
  const first = classifyRuntimeFailure({
    ok: false,
    ready: true,
    error: "This operation was aborted",
    workloadKind: "kv-cache-fill",
    canonicalDiagnostic: true,
    attempt: 1,
    maxAttempts: 3,
  });
  const third = classifyRuntimeFailure({
    ok: false,
    ready: true,
    error: "This operation was aborted",
    workloadKind: "kv-cache-fill",
    canonicalDiagnostic: true,
    attempt: 3,
    maxAttempts: 3,
  });
  assert.equal(first?.cause, "request_timeout");
  assert.equal(first?.action, "retry_same_config");
  assert.equal(third?.action, "skip_larger_targets");
  assert.equal(third?.retry_exhausted, true);
});

test("classifies a preserved Undici header-timeout code as a diagnostic timeout", () => {
  const failure = classifyRuntimeFailure({
    ok: false,
    ready: true,
    error: "fetch failed; caused by [UND_ERR_HEADERS_TIMEOUT] Headers Timeout Error",
    workloadKind: "kv-cache-fill",
    canonicalDiagnostic: true,
    attempt: 3,
    maxAttempts: 3,
  });

  assert.equal(failure?.cause, "request_timeout");
  assert.equal(failure?.phase, "kv_cache_fill");
  assert.equal(failure?.action, "skip_larger_targets");
  assert.equal(failure?.retry_exhausted, true);
});

test("exhausted canonical fill transport errors prune larger targets", () => {
  const failure = classifyRuntimeFailure({
    ok: false,
    ready: true,
    error: "fetch failed: ECONNRESET",
    workloadKind: "kv-cache-fill",
    canonicalDiagnostic: true,
    attempt: 3,
    maxAttempts: 3,
  });

  assert.equal(failure?.cause, "transport_error");
  assert.equal(failure?.phase, "kv_cache_fill");
  assert.equal(failure?.action, "skip_larger_targets");
});

test("a non-ladder KV cache fill transport failure skips only its config", () => {
  const failure = classifyRuntimeFailure({
    ok: false,
    ready: true,
    error: "fetch failed: ECONNRESET",
    workloadKind: "kv-cache-fill",
    canonicalDiagnostic: false,
    attempt: 3,
    maxAttempts: 3,
  });

  assert.equal(failure?.cause, "transport_error");
  assert.equal(failure?.phase, "kv_cache_fill");
  assert.equal(failure?.action, "skip_config_continue");
});

test("does not infer OOM from shared allocation alone", () => {
  const failure = classifyRuntimeFailure({
    ok: false,
    ready: true,
    error: "invalid completion",
    fitStatus: "unknown",
  });
  assert.equal(failure?.cause, "invalid_completion");
});

test("aborts on persistence failures", () => {
  const failure = classifyRuntimeFailure({
    ok: false,
    error: "ENOSPC: no space left on device while writing result",
  });
  assert.equal(failure?.cause, "persistence_error");
  assert.equal(failure?.action, "abort_benchmark");
});

test("aborts the benchmark when mandatory native telemetry is unavailable", () => {
  const failure = classifyRuntimeFailure({
    ok: false,
    error: "native telemetry unavailable: helper timed out",
  });
  assert.equal(failure?.cause, "native_telemetry_unavailable");
  assert.equal(failure?.phase, "telemetry");
  assert.equal(failure?.action, "abort_benchmark");
  assert.equal(failure?.retryable, false);
});

test("native helper spawn failures remain telemetry failures, not llama-server failures", () => {
  const failure = classifyRuntimeFailure({
    ok: false,
    error: "native telemetry unavailable: helper failed: spawn C:\\calibr-metrics-adapter.exe ENOENT",
  });
  assert.equal(failure?.cause, "native_telemetry_unavailable");
  assert.equal(failure?.phase, "telemetry");
  assert.equal(failure?.action, "abort_benchmark");
});

test("classifies an aborted readiness probe as user cancellation", () => {
  const failure = classifyRuntimeFailure({
    ok: false,
    ready: false,
    readinessReason: "aborted",
  });
  assert.equal(failure?.cause, "user_cancelled");
  assert.equal(failure?.phase, "readiness");
  assert.equal(failure?.action, "abort_benchmark");
});

test("classifies llama.cpp assertions as profile-specific engine assertions", () => {
  const failure = classifyRuntimeFailure({
    ok: false,
    ready: false,
    stderr: "ggml-cuda.cu:814: GGML_ASSERT(tensor->nb[0] == ggml_element_size(tensor)) failed",
  });
  assert.equal(failure?.cause, "engine_assert");
  assert.equal(failure?.phase, "load");
  assert.equal(failure?.action, "abandon_profile");
  assert.equal(failure?.retryable, false);
});

test("classifies CUDA KV cache OOM as context initialization memory failure", () => {
  const failure = classifyRuntimeFailure({
    ok: false,
    ready: false,
    readinessReason: "exited",
    error: "server did not become ready (exited)",
    stderr: "E ggml_backend_cuda_buffer_type_alloc_buffer: allocating 2720.00 MiB on device 0: cudaMalloc failed: out of memory\nE llama_init_from_model: failed to initialize the context: failed to allocate buffer for kv cache",
  });
  assert.equal(failure?.cause, "cuda_kv_cache_oom");
  assert.equal(failure?.phase, "context_init");
  assert.equal(failure?.action, "reduce_kv_cache_or_context");
  assert.equal(failure?.retryable, false);
});
