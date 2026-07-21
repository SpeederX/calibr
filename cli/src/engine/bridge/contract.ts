// Shared wire types and error signaling for the PS<->Node bridge. See
// calibr-casebook/plans/2026-07-21-ps-node-bridge-contract.md for the
// contract these types implement. Kept dependency-free so both the
// dispatcher entrypoint and every op-registry module can import it without
// a circular reference.

export type BridgeErrorCode = "bad-envelope" | "unknown-op" | "bad-payload" | "internal";

export interface BridgeRequest {
  bridge: 1;
  op: string;
  payload: unknown;
}

export interface BridgeSuccess {
  bridge: 1;
  ok: true;
  result: unknown;
}

export interface BridgeFailure {
  bridge: 1;
  ok: false;
  error: { code: BridgeErrorCode; message: string };
}

export type BridgeResponse = BridgeSuccess | BridgeFailure;

// An op handler returns a plain result value (success) or throws:
//   - BridgePayloadError for a payload validation problem ("bad-payload")
//   - anything else for an unexpected failure ("internal")
export type OpHandler = (payload: unknown) => Promise<unknown> | unknown;

export class BridgePayloadError extends Error {}
