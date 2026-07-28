export type FailurePhase =
  | "preflight"
  | "compatibility"
  | "spawn"
  | "load"
  | "context_init"
  | "readiness"
  | "warmup"
  | "workload_prepare"
  | "kv_cache_fill"
  /** Legacy cached-prefix preparation phase. */
  | "kv_fill"
  | "completion"
  | "persistence"
  | "telemetry"
  | "unknown";

export type FailureCause =
  | "model_missing"
  | "unsupported_architecture"
  | "unsupported_argument"
  | "incompatible_cache_profile"
  | "engine_assert"
  | "cuda_kv_cache_oom"
  | "load_oom"
  | "load_process_exit"
  | "readiness_timeout"
  | "request_timeout"
  | "transport_error"
  | "invalid_completion"
  | "user_cancelled"
  | "engine_unavailable"
  | "native_telemetry_unavailable"
  | "persistence_error"
  | "unknown";

export type FailureAction =
  | "retry_same_config"
  | "skip_config_continue"
  | "skip_larger_targets"
  | "abandon_profile"
  | "abandon_heavier"
  | "abandon_model"
  | "reduce_kv_cache_or_context"
  | "abort_benchmark";

export interface RuntimeFailure {
  phase: FailurePhase;
  cause: FailureCause;
  evidence: string;
  action: FailureAction;
  retryable: boolean;
  attempts: number;
  retry_exhausted: boolean;
}

export interface FailureClassificationInput {
  ok?: boolean | null;
  ready?: boolean | null;
  readinessReason?: "ready" | "timeout" | "exited" | "aborted" | null;
  error?: string | null;
  stderr?: string | null;
  fitStatus?: string | null;
  unsupportedArchitecture?: string | null;
  workloadKind?: string | null;
  /** True only for a canonical, unconditional, non-multimodal diagnostic ladder row. */
  canonicalDiagnostic?: boolean;
  attempt?: number;
  maxAttempts?: number;
}

interface FailurePolicy {
  action: FailureAction;
  exhaustedAction: FailureAction;
  retryable: boolean;
}

interface FailureMatch {
  cause: FailureCause;
  phase: FailurePhase;
}

const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;]*m/g;
const MEMORY_ALLOCATION_PATTERNS = [
  /out of memory/i,
  /cuda.*alloc.*fail/i,
  /failed to allocate/i,
  /not enough memory/i,
];
const INCOMPATIBLE_CACHE_PATTERNS = [
  /quantized V cache.*requires Flash Attention/i,
  /cache type.*not supported/i,
  /cannot use.*cache.*Flash Attention/i,
];

function includesAny(value: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(value));
}

function failureEvidence(
  error: string,
  stderr: string,
  fallback: string,
): string {
  const lastStderrLine = stderr.trim().split(/\r?\n/).filter(Boolean).at(-1);
  const source = error.trim() || lastStderrLine || fallback;
  return source.replace(ANSI_ESCAPE_PATTERN, "").slice(0, 500);
}

function contextTargetPhase(workloadKind: string): FailurePhase {
  if (workloadKind === "kv-cache-fill") return "kv_cache_fill";
  if (workloadKind === "kv-fill") return "kv_fill";
  return "completion";
}

function actionFor(
  cause: FailureCause,
  canonicalDiagnostic: boolean,
): FailurePolicy {
  const skipTarget: FailureAction =
    canonicalDiagnostic
      ? "skip_larger_targets"
      : "skip_config_continue";

  switch (cause) {
    case "unsupported_architecture":
      return {
        action: "abandon_model",
        exhaustedAction: "abandon_model",
        retryable: false,
      };
    case "unsupported_argument":
    case "incompatible_cache_profile":
    case "engine_assert":
      return {
        action: "abandon_profile",
        exhaustedAction: "abandon_profile",
        retryable: false,
      };
    case "cuda_kv_cache_oom":
      return {
        action: "reduce_kv_cache_or_context",
        exhaustedAction: "reduce_kv_cache_or_context",
        retryable: false,
      };
    case "load_oom":
      return {
        action: "abandon_heavier",
        exhaustedAction: "abandon_heavier",
        retryable: false,
      };
    case "request_timeout":
    case "transport_error":
      return {
        action: "retry_same_config",
        exhaustedAction: skipTarget,
        retryable: true,
      };
    case "model_missing":
      return {
        action: "skip_config_continue",
        exhaustedAction: "skip_config_continue",
        retryable: false,
      };
    case "user_cancelled":
    case "engine_unavailable":
    case "native_telemetry_unavailable":
    case "persistence_error":
      return {
        action: "abort_benchmark",
        exhaustedAction: "abort_benchmark",
        retryable: false,
      };
    case "load_process_exit":
    case "readiness_timeout":
    case "invalid_completion":
    case "unknown":
      return {
        action: "retry_same_config",
        exhaustedAction: "skip_config_continue",
        retryable: true,
      };
  }
}

function classifyFailure(
  input: FailureClassificationInput,
  combined: string,
  workloadKind: string,
): FailureMatch {
  if (
    /model file\(s\) not found|no such file or directory|failed to open.*gguf/i.test(
      combined,
    )
  ) {
    return { cause: "model_missing", phase: "preflight" };
  }

  if (
    input.unsupportedArchitecture ||
    /unknown model architecture/i.test(combined)
  ) {
    return { cause: "unsupported_architecture", phase: "compatibility" };
  }

  // The helper process can itself fail with spawn/ENOENT. Preserve the outer
  // native-telemetry cause before matching generic llama-server availability.
  if (/native telemetry unavailable|NativeTelemetryUnavailableError/i.test(combined)) {
    return { cause: "native_telemetry_unavailable", phase: "telemetry" };
  }

  // Check engine availability before the generic compatibility pattern. Messages such
  // as "compatibility check failed: could not inspect llama-server" describe a
  // missing engine, not an unsupported CLI option.
  if (
    /spawn .*ENOENT|llama_server_exe missing|backend unavailable|could not inspect llama-server/i.test(
      combined,
    )
  ) {
    return { cause: "engine_unavailable", phase: "spawn" };
  }

  if (
    /compatibility check failed|unknown argument|unrecognized option|invalid argument.*--/i.test(
      combined,
    )
  ) {
    return { cause: "unsupported_argument", phase: "compatibility" };
  }

  if (includesAny(combined, INCOMPATIBLE_CACHE_PATTERNS)) {
    return { cause: "incompatible_cache_profile", phase: "load" };
  }

  if (/GGML_ASSERT|ggml assertion|assertion.*failed/i.test(combined)) {
    return { cause: "engine_assert", phase: "load" };
  }

  if (
    /failed to initialize the context: failed to allocate buffer for kv cache|failed to allocate buffer for kv cache|cudaMalloc failed: out of memory[\s\S]{0,300}kv cache|kv cache[\s\S]{0,300}cudaMalloc failed/i.test(
      combined,
    )
  ) {
    return { cause: "cuda_kv_cache_oom", phase: "context_init" };
  }

  if (includesAny(combined, MEMORY_ALLOCATION_PATTERNS)) {
    return {
      cause: "load_oom",
      phase: input.ready === false ? "load" : "completion",
    };
  }

  if (input.readinessReason === "aborted") {
    return { cause: "user_cancelled", phase: "readiness" };
  }

  if (
    /user cancel|cancelled by user|canceled by user|SIGINT|SIGTERM/i.test(
      combined,
    )
  ) {
    return { cause: "user_cancelled", phase: "unknown" };
  }

  if (
    /ENOSPC|disk full|no space left|results? (?:file )?.*not writable|EACCES.*(?:result|log)/i.test(
      combined,
    )
  ) {
    return { cause: "persistence_error", phase: "persistence" };
  }

  if (
    input.readinessReason === "timeout" ||
    /readiness timeout|server did not become ready \(timeout\)/i.test(combined)
  ) {
    return { cause: "readiness_timeout", phase: "readiness" };
  }

  if (
    input.readinessReason === "exited" ||
    (input.ready === false &&
      /server did not become ready \(exited\)/i.test(combined))
  ) {
    return { cause: "load_process_exit", phase: "load" };
  }

  if (
    /timed? ?out|operation was aborted|AbortError|headers timeout|body timeout|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT/i.test(
      combined,
    )
  ) {
    return {
      cause: "request_timeout",
      phase: contextTargetPhase(workloadKind),
    };
  }

  if (
    /fetch failed|ECONNRESET|ECONNREFUSED|socket|network|HTTP 5\d\d/i.test(
      combined,
    )
  ) {
    return {
      cause: "transport_error",
      phase: contextTargetPhase(workloadKind),
    };
  }

  if (
    /too few tokens|invalid completion|no readable stream|invalid JSON|response.*missing/i.test(
      combined,
    )
  ) {
    return { cause: "invalid_completion", phase: "completion" };
  }

  if (input.ready === false) {
    return { cause: "load_process_exit", phase: "load" };
  }

  return { cause: "unknown", phase: "completion" };
}

export function classifyRuntimeFailure(
  input: FailureClassificationInput,
): RuntimeFailure | null {
  if (input.ok === true) return null;

  const error = String(input.error ?? "");
  const stderr = String(input.stderr ?? "");
  const combined = `${error}\n${stderr}`;
  const attempt = Math.max(1, Math.trunc(input.attempt ?? 1));
  const maxAttempts = Math.max(1, Math.trunc(input.maxAttempts ?? 3));
  const workloadKind = String(input.workloadKind ?? "baseline");
  const match = classifyFailure(input, combined, workloadKind);
  const policy = actionFor(match.cause, input.canonicalDiagnostic === true);
  const retryExhausted = policy.retryable && attempt >= maxAttempts;

  return {
    phase: match.phase,
    cause: match.cause,
    evidence: failureEvidence(error, stderr, match.cause),
    action: retryExhausted ? policy.exhaustedAction : policy.action,
    retryable: policy.retryable,
    attempts: attempt,
    retry_exhausted: retryExhausted,
  };
}

export function failureSummaryLabel(failure: RuntimeFailure): string {
  return `${failure.cause} during ${failure.phase}: ${failure.evidence}`;
}
