// Plain explanations for a "could not check" answer: which step of the scan stopped, and what the caller
// can do next. The `error` text stays as it was (callers already show it); these two fields are added so an
// app or agent can show the step and the next action without parsing prose.
//
// Steps, in the order a scan runs them:
//   lookup  - fetching the verified source (scan by address only)
//   flatten - joining a multi-file verified source into one file (scan by address only)
//   compile - compiling the source with solc
//   setup   - deploying the contract on a fresh local chain
//   search  - trying candidate exploits

export type ScanStep = "lookup" | "flatten" | "compile" | "setup" | "search";
export type ScanMode = "address" | "source";

type Explanation = { step: ScanStep; nextStep: string };

const PASTE = "paste the source in Pre-check on enclaus.dev/app/precheck (or POST it to /v1/scan)";

// Keys are the `kind` codes the scan API already sends (lookup kinds, PrepareReason, and the scan's own).
const EXPLAIN: Record<string, (mode: ScanMode) => Explanation> = {
  "not-verified": () => ({ step: "lookup", nextStep: `Verify the contract's source on Sourcify or Blockscout, then scan the address again. Or ${PASTE}.` }),
  "multi-file": () => ({ step: "lookup", nextStep: `Flatten the verified source into one file and ${PASTE}.` }),
  "fetch-failed": () => ({ step: "lookup", nextStep: "The verified-source services did not answer. Try again in a few minutes." }),
  "flatten-failed": () => ({ step: "flatten", nextStep: `Flatten the source yourself (for example with forge flatten) and ${PASTE}.` }),
  "does-not-compile": (mode) => ({ step: "compile", nextStep: mode === "address" ? `The verified source did not compile with the compilers the scanner has. ${cap(PASTE)}, adjusted so it compiles.` : "Fix the compile error given in the message and send the source again." }),
  "compiler-failed": () => ({ step: "compile", nextStep: "The compiler stopped on our side. Try again in a minute; if it repeats, tell us the address or contract name." }),
  "exploit-does-not-compile": () => ({ step: "compile", nextStep: "This is on our side, not in your contract. Try again later; if it repeats, tell us the address or contract name." }),
  "no-deployable-contract": (mode) => ({ step: "compile", nextStep: mode === "address" ? "The verified source has only interfaces, libraries or abstract contracts, so there is nothing to deploy. Scan the contract that holds the logic instead." : "The contract to deploy is an interface, library or abstract contract, or its constructor takes types the scan cannot fill. Send the name of a contract the message lists as target, or include the contract that holds the logic." }),
  "unknown-target": (mode) => ({ step: "compile", nextStep: mode === "address" ? "The verified source does not hold the contract it was verified as. Paste the source and name the contract as target." : "No contract in the source has that name (names are case sensitive). Send one of the names the message lists as target, or leave target out to let Kestrel pick." }),
  "setup-reverted": (mode) => ({ step: "setup", nextStep: mode === "address" ? `${cap(PASTE)} with a Scenario contract whose constructor deploys it with real arguments and the contracts it needs.` : "Send a Scenario contract whose constructor deploys the target with real arguments and the contracts it needs, or send the contract without a Scenario." }),
  "no-callable-functions": () => ({ step: "search", nextStep: "Kestrel only calls state-changing functions, and this contract has none it can call. If the funds sit in another contract, scan that one." }),
  "nothing-scanned": () => ({ step: "search", nextStep: `Nothing was tried. ${cap(PASTE)} with a Scenario so Kestrel knows how the contract is set up.` }),
  "timeout": (mode) => ({ step: "search", nextStep: mode === "address" ? `The scan ran out of time (usually the setup is slow). Try again when it is quieter, or ${PASTE} with a Scenario.` : "The scan ran out of time. Try again when it is quieter, or send a smaller source." }),
};

function cap(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The step and next action for a could-not-check `kind`, or null when the kind is not one. */
export function explainCouldNotCheck(kind: unknown, mode: ScanMode): Explanation | null {
  if (typeof kind !== "string" || !Object.hasOwn(EXPLAIN, kind)) return null;
  return EXPLAIN[kind]!(mode);
}

/** Adds `step` and `nextStep` to an error body that carries a known `kind`; other bodies pass through. */
export function withNextStep<T extends Record<string, unknown>>(body: T, mode: ScanMode): T {
  const explained = explainCouldNotCheck(body.kind, mode);
  return explained ? { ...body, ...explained } : body;
}
