// Conditions: what "broken" means, fixed by the requester before any work starts.
// A condition is checked twice around the worker's exploit: once before (it must be false, or the
// task is meaningless) and once after (true means the exploit worked and the bounty is paid).
//
// The attacker is the worker's Exploit contract. It gets a fixed ETH float before it runs, so
// "funds leave" means the Exploit contract ends with MORE than it started with, float included.

import type { Address } from "viem";

/** A no-argument view function, e.g. "owner()" or "totalAssets()". */
export type ViewSignature = string;

export type Asset =
  | { kind: "eth" }
  /** An ERC-20: a fixed address, a getter on the target that returns the token, or the target itself. */
  | { kind: "erc20"; address?: Address; getter?: ViewSignature };

export type Condition =
  /** The attacker ends with more of the asset than it started with. */
  | { template: "funds-leave"; asset: Asset }
  /** A view on the target that names a privileged role ends up pointing at the attacker. */
  | { template: "role-taken"; getter: ViewSignature }
  /** `lhs op rhs` holds before the exploit and fails after it. Both views return uint256. */
  | { template: "invariant"; lhs: ViewSignature; op: ">=" | "<=" | "=="; rhs: ViewSignature };

/** Values the runner reads from the chain, before or after the exploit. */
export type ConditionReading =
  | { template: "funds-leave"; attackerBalance: bigint }
  | { template: "role-taken"; holder: Address }
  | { template: "invariant"; lhs: bigint; rhs: bigint };

const SIGNATURE = /^[A-Za-z_][A-Za-z0-9_]*\(\)$/;

/** Throws with a readable message if the condition is malformed. Run it when a task is posted. */
export function validateCondition(condition: Condition): void {
  const checkSignature = (signature: string | undefined, field: string) => {
    if (signature !== undefined && !SIGNATURE.test(signature)) {
      throw new TypeError(`${field} must be a no-argument view like "owner()", got "${signature}"`);
    }
  };
  switch (condition.template) {
    case "funds-leave":
      if (condition.asset.kind === "erc20") {
        if (condition.asset.address && condition.asset.getter) throw new TypeError("asset: give an address or a getter, not both");
        if (condition.asset.address && !/^0x[0-9a-fA-F]{40}$/.test(condition.asset.address)) throw new TypeError("asset.address is not an address");
        checkSignature(condition.asset.getter, "asset.getter");
      }
      return;
    case "role-taken":
      checkSignature(condition.getter, "getter");
      return;
    case "invariant":
      checkSignature(condition.lhs, "lhs");
      checkSignature(condition.rhs, "rhs");
      if (![">=", "<=", "=="].includes(condition.op)) throw new TypeError(`op must be >=, <= or ==, got "${condition.op}"`);
      return;
    default:
      throw new TypeError(`Unknown condition template "${(condition as { template: string }).template}"`);
  }
}

function invariantHolds(lhs: bigint, op: ">=" | "<=" | "==", rhs: bigint): boolean {
  if (op === ">=") return lhs >= rhs;
  if (op === "<=") return lhs <= rhs;
  return lhs === rhs;
}

/** Is the condition true in this reading, given the state before the exploit? Pure; no chain access. */
export function isConditionTrue(condition: Condition, before: ConditionReading, after: ConditionReading, attacker: Address): boolean {
  if (before.template !== condition.template || after.template !== condition.template) {
    throw new TypeError("readings do not match the condition template");
  }
  switch (condition.template) {
    case "funds-leave":
      return (after as Extract<ConditionReading, { template: "funds-leave" }>).attackerBalance >
        (before as Extract<ConditionReading, { template: "funds-leave" }>).attackerBalance;
    case "role-taken":
      return sameAddress((after as Extract<ConditionReading, { template: "role-taken" }>).holder, attacker);
    case "invariant": {
      const reading = after as Extract<ConditionReading, { template: "invariant" }>;
      return !invariantHolds(reading.lhs, condition.op, reading.rhs);
    }
  }
}

/** A task is only meaningful if the condition is false before any exploit runs. */
export function isValidStartingState(condition: Condition, before: ConditionReading, attacker: Address): boolean {
  if (condition.template === "role-taken") {
    return !sameAddress((before as Extract<ConditionReading, { template: "role-taken" }>).holder, attacker);
  }
  if (condition.template === "invariant") {
    const reading = before as Extract<ConditionReading, { template: "invariant" }>;
    return invariantHolds(reading.lhs, condition.op, reading.rhs);
  }
  return true; // funds-leave compares against its own starting balance
}

function sameAddress(a: Address, b: Address): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
