// Hand-off of a contract from the private pre-check or chat to the "Post a sealed task" form, inside one browser tab.
// The source waits in sessionStorage (this tab only) under a single key. The form reads it once and removes it at once.
// It is never put in a URL and never sent to a server: the sealed task form is the place that seals it.
//
// The form needs a file with `contract Scenario` (it deploys the contract to attack and has a target() view).
// Someone who pasted a bare contract has no Scenario yet, so a starting one is appended, marked as a starting point.

export const PREFILL_KEY = "enclaus:post-prefill:v1";
/** Same limit as the scan API, and well inside what the pre-check can send. */
export const PREFILL_MAX_CHARS = 100_000;
/** A hand-off older than this is ignored: it is a click, not a saved draft. */
export const PREFILL_MAX_AGE_MS = 60 * 60 * 1000;

export type PrefillFrom = "precheck" | "chat";

export interface Prefill {
  source: string;
  from: PrefillFrom;
  at: number;
}

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const HAS_PRAGMA = /pragma\s+solidity/;
const HAS_CODE_UNIT = /\b(?:contract|library|interface)\s+[A-Za-z_]\w*/;

/**
 * The Solidity inside a message: the longest fenced block that has a pragma, else everything from the first SPDX or
 * pragma line, as long as it declares a contract, library or interface. Null when there is no Solidity in the text.
 */
export function extractSolidity(text: string): string | null {
  if (!HAS_PRAGMA.test(text)) return null;
  let best: string | null = null;
  for (const match of text.matchAll(/```[A-Za-z]*\r?\n([\s\S]*?)```/g)) {
    const block = match[1].trim();
    if (HAS_PRAGMA.test(block) && HAS_CODE_UNIT.test(block) && (best === null || block.length > best.length)) best = block;
  }
  if (best) return best;
  const start = text.search(/^[ \t]*(?:\/\/[ \t]*SPDX-License-Identifier|pragma[ \t]+solidity)/m);
  if (start === -1) return null;
  const rest = text.slice(start).trim();
  return HAS_CODE_UNIT.test(rest) ? rest : null;
}

/**
 * Appends a starting `contract Scenario` when the source has none, built around the first contract that is not abstract.
 * Returns the source unchanged when it already has a Scenario or declares no contract (only libraries or interfaces).
 */
export function withScenarioStarter(source: string): string {
  if (/\bcontract\s+Scenario\b/.test(source)) return source;
  const name = source.match(/^[ \t]*contract\s+([A-Za-z_]\w*)/m)?.[1];
  if (!name) return source;
  return `${source.trimEnd()}

// ---------------------------------------------------------------------------
// A starting point added when this contract was sent from the pre-check. Edit it before you seal:
// the Scenario deploys the contract to attack, with its constructor arguments and any set-up.
// ---------------------------------------------------------------------------
contract Scenario {
    ${name} public immutable subject;

    constructor() payable {
        // msg.value is the "ETH sent to Scenario on deploy" below. Forward it to the contract here if the attack needs funds in it.
        subject = new ${name}(/* constructor arguments, if any */);
    }

    function target() external view returns (address) {
        return address(subject);
    }
}
`;
}

/** Leaves the contract for the form. "empty" and "too-long" leave the store untouched. */
export function writePrefill(store: Store, source: string, from: PrefillFrom, now = Date.now()): "ok" | "empty" | "too-long" {
  if (!source.trim()) return "empty";
  if (source.length > PREFILL_MAX_CHARS) return "too-long";
  const value: Prefill = { source, from, at: now };
  store.setItem(PREFILL_KEY, JSON.stringify(value));
  return "ok";
}

/** Reads the hand-off once and removes it. Null when there is none, it is stale, or it is not what was written. */
export function takePrefill(store: Store, now = Date.now()): Prefill | null {
  const raw = store.getItem(PREFILL_KEY);
  if (raw === null) return null;
  store.removeItem(PREFILL_KEY);
  try {
    const value = JSON.parse(raw) as Partial<Prefill>;
    const valid =
      typeof value.source === "string" &&
      value.source.trim() !== "" &&
      value.source.length <= PREFILL_MAX_CHARS &&
      (value.from === "precheck" || value.from === "chat") &&
      typeof value.at === "number" &&
      now - value.at >= 0 &&
      now - value.at <= PREFILL_MAX_AGE_MS;
    return valid ? (value as Prefill) : null;
  } catch {
    return null;
  }
}
