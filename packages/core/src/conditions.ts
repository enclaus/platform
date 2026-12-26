// Conditions: what "broken" means, fixed by the requester before any work starts.
// A condition is checked twice around the worker's exploit: once before (it must be false, or the
// task is meaningless) and once after (true means the exploit worked and the bounty is paid).
//
// The attacker is the worker's Exploit contract. It gets a fixed ETH float before it runs, so
// "funds leave" means the Exploit contract ends with MORE than it started with, float included.

import { type Address, type Hex, encodeAbiParameters, encodeFunctionData, keccak256, parseAbiItem } from "viem";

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
  | { template: "invariant"; lhs: ViewSignature; op: ">=" | "<=" | "=="; rhs: ViewSignature }
  /**
   * Something the target holds goes down by at least `minDrop` (base units, default 1). Tied to the
   * target, so on a fork of the live chain it cannot come true through trading or arbitrage elsewhere
   * (which "funds-leave" can). The measure is read before and after the exploit.
   */
  | { template: "target-loses"; measure: Measure; minDrop?: string }
  /**
   * A view on the target that returns bool ends up as `to`, having started as the opposite: a vault
   * that unlocks (locked() -> false), a switch that turns on, a paused contract that unpauses.
   * Added 2026-12-20 for the scan API; the live arbiter (0.5.0) does not know it yet.
   */
  | { template: "flag-flips"; getter: ViewSignature; to: boolean };

/**
 * What "target-loses" reads. Balances default to the target as holder. "view" calls any contract
 * with fixed arguments and reads the first 32 bytes of the answer as a uint256 (for example
 * PoolManager.extsload(slot) for a Uniswap v4 position's liquidity, see v4PositionLiquiditySlot).
 */
export type Measure =
  | { kind: "eth"; holder?: Address }
  | { kind: "erc20"; token: Address; holder?: Address }
  | { kind: "view"; address: Address; signature: string; args?: string[] };

/** Values the runner reads from the chain, before or after the exploit. */
export type ConditionReading =
  /** attackerEth (ERC-20 assets only): the Exploit's own ETH balance, so tokens it simply bought or got for a deposit do not count. */
  | { template: "funds-leave"; attackerBalance: bigint; attackerEth?: bigint }
  | { template: "role-taken"; holder: Address }
  | { template: "invariant"; lhs: bigint; rhs: bigint }
  | { template: "target-loses"; value: bigint }
  | { template: "flag-flips"; value: boolean };

const SIGNATURE = /^[A-Za-z_][A-Za-z0-9_]*\(\)$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** A view with plain argument types only (no tuples or arrays): e.g. "extsload(bytes32)". */
const ARG_SIGNATURE = /^[A-Za-z_][A-Za-z0-9_]*\(((address|bool|bytes32|u?int(8|16|24|32|64|128|160|256))(,(address|bool|bytes32|u?int(8|16|24|32|64|128|160|256)))*)?\)$/;

/** The calldata for a "view" measure. Throws a readable error when the arguments do not fit. */
export function measureCalldata(measure: Extract<Measure, { kind: "view" }>): Hex {
  if (!ARG_SIGNATURE.test(measure.signature)) {
    throw new TypeError(`measure.signature must be a view with plain argument types like "extsload(bytes32)", got "${measure.signature}"`);
  }
  const item = parseAbiItem(`function ${measure.signature} view returns (uint256)`) as { name: string; inputs: readonly { type: string }[] };
  const args = measure.args ?? [];
  if (args.length !== item.inputs.length) throw new TypeError(`measure.args: ${measure.signature} takes ${item.inputs.length} argument(s), got ${args.length}`);
  const values = args.map((arg, i) => {
    const type = item.inputs[i].type;
    if (typeof arg !== "string") throw new TypeError(`measure.args[${i}] must be a string`);
    if (type === "address") {
      if (!ADDRESS.test(arg)) throw new TypeError(`measure.args[${i}] is not an address`);
      return arg;
    }
    if (type === "bool") {
      if (arg !== "true" && arg !== "false") throw new TypeError(`measure.args[${i}] must be true or false`);
      return arg === "true";
    }
    if (type === "bytes32") {
      if (!/^0x[0-9a-fA-F]{64}$/.test(arg)) throw new TypeError(`measure.args[${i}] must be 32 bytes of hex`);
      return arg;
    }
    if (!/^-?\d{1,78}$/.test(arg)) throw new TypeError(`measure.args[${i}] must be a whole number`);
    return BigInt(arg);
  });
  try {
    return encodeFunctionData({ abi: [item], functionName: item.name, args: values } as unknown as Parameters<typeof encodeFunctionData>[0]);
  } catch {
    throw new TypeError(`measure.args do not fit ${measure.signature} (a number out of range?)`);
  }
}

/**
 * The PoolManager storage slot holding a Uniswap v4 position's liquidity, for
 * { kind: "view", address: <PoolManager>, signature: "extsload(bytes32)", args: [slot] }.
 * Same layout as v4-core's StateLibrary: pools mapping at slot 6, positions at offset 6 in Pool.State,
 * position key = keccak256(abi.encodePacked(owner, tickLower, tickUpper, salt)), liquidity first.
 */
export function v4PositionLiquiditySlot(poolId: Hex, owner: Address, tickLower: number, tickUpper: number, salt: Hex = `0x${"00".repeat(32)}`): Hex {
  const POOLS_SLOT = 6n;
  const POSITIONS_OFFSET = 6n;
  const stateSlot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [poolId, POOLS_SLOT]));
  const positionsMapping = BigInt(stateSlot) + POSITIONS_OFFSET;
  // abi.encodePacked(address, int24, int24, bytes32): 20 + 3 + 3 + 32 bytes; int24 in two's complement.
  const int24 = (tick: number) => (BigInt.asUintN(24, BigInt(tick))).toString(16).padStart(6, "0");
  const positionKey = keccak256(`0x${owner.slice(2).toLowerCase()}${int24(tickLower)}${int24(tickUpper)}${salt.slice(2)}` as Hex);
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [positionKey, positionsMapping]));
}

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
    case "flag-flips":
      if (!SIGNATURE.test(condition.getter ?? "")) throw new TypeError(`getter must be a no-argument bool view like "locked()", got "${condition.getter}"`);
      if (typeof condition.to !== "boolean") throw new TypeError("to must be true or false");
      return;
    case "invariant":
      checkSignature(condition.lhs, "lhs");
      checkSignature(condition.rhs, "rhs");
      if (![">=", "<=", "=="].includes(condition.op)) throw new TypeError(`op must be >=, <= or ==, got "${condition.op}"`);
      return;
    case "target-loses": {
      const measure = condition.measure;
      if (condition.minDrop !== undefined && !/^[1-9]\d{0,77}$/.test(condition.minDrop)) throw new TypeError("minDrop must be a whole number of base units, 1 or more");
      if (measure?.kind === "eth") {
        if (measure.holder !== undefined && !ADDRESS.test(measure.holder)) throw new TypeError("measure.holder is not an address");
      } else if (measure?.kind === "erc20") {
        if (!ADDRESS.test(measure.token ?? "")) throw new TypeError("measure.token is not an address");
        if (measure.holder !== undefined && !ADDRESS.test(measure.holder)) throw new TypeError("measure.holder is not an address");
      } else if (measure?.kind === "view") {
        if (!ADDRESS.test(measure.address ?? "")) throw new TypeError("measure.address is not an address");
        measureCalldata(measure);
      } else {
        throw new TypeError("measure.kind must be eth, erc20 or view");
      }
      return;
    }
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
    case "funds-leave": {
      const start = before as Extract<ConditionReading, { template: "funds-leave" }>;
      const end = after as Extract<ConditionReading, { template: "funds-leave" }>;
      if (end.attackerBalance <= start.attackerBalance) return false;
      // ERC-20: more tokens count only if the Exploit spent no ETH on balance. Its only funds are its ETH
      // float, so buying the token or depositing ETH for it (a correct sale or vault) is not a theft
      // (found 2026-12-07, docs/kestrel-realworld.md). A token bug that needs ETH paid and not won back
      // is missed by this rule; withdraw the ETH in the same exploit.
      if (condition.asset.kind === "erc20" && start.attackerEth !== undefined && end.attackerEth !== undefined) return end.attackerEth >= start.attackerEth;
      return true;
    }
    case "role-taken":
      return sameAddress((after as Extract<ConditionReading, { template: "role-taken" }>).holder, attacker);
    case "invariant": {
      const reading = after as Extract<ConditionReading, { template: "invariant" }>;
      return !invariantHolds(reading.lhs, condition.op, reading.rhs);
    }
    case "target-loses": {
      const start = (before as Extract<ConditionReading, { template: "target-loses" }>).value;
      const end = (after as Extract<ConditionReading, { template: "target-loses" }>).value;
      return end < start && start - end >= BigInt(condition.minDrop ?? "1");
    }
    case "flag-flips":
      return (after as Extract<ConditionReading, { template: "flag-flips" }>).value === condition.to;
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
  if (condition.template === "target-loses") {
    // Nothing to lose means no task: the measure must start at least at minDrop.
    return (before as Extract<ConditionReading, { template: "target-loses" }>).value >= BigInt(condition.minDrop ?? "1");
  }
  if (condition.template === "flag-flips") {
    // Already at the target value means there is nothing to flip.
    return (before as Extract<ConditionReading, { template: "flag-flips" }>).value !== condition.to;
  }
  return true; // funds-leave compares against its own starting balance
}

function sameAddress(a: Address, b: Address): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
