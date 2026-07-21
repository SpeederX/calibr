// The generated shell injects legacy JSON payloads before the bundled app.
// The renderer validates optional fields at each use site while the payload
// contract is migrated to explicit interfaces.
declare const DATA: any;
declare const WINNERS: any;
declare const CFG: any;
declare const POLICY_DECISION: any;
declare const GENERATED_AT: string;

export const injectedData = DATA;
export const injectedWinners = WINNERS;
export const injectedConfig = CFG;
export const injectedPolicyDecision = POLICY_DECISION;
export const injectedGeneratedAt = GENERATED_AT;
