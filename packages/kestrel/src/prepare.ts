// Turns what an agent sends into something Kestrel can scan, forgivingly:
//   - no `contract Scenario`: write one that deploys the most likely target contract (constructor
//     arguments filled with simple values) and gives it the scenario's ETH;
//   - which "broken" to look for: the caller's condition first, then the likely ones for this
//     contract (ETH leaving, the contract's own token, a token it names, any address-returning
//     role getter), all checked around the same exploit run.
// Pure apart from one `forge build` to read the contracts' ABIs. Runs before any payment is taken.

import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import type { AbiFunction, AbiParameter } from "viem";
import { type Condition, validateCondition } from "@enclaus/core";
import { compile, removeWorkdir } from "@enclaus/runner";
import { sourceCandidates } from "./repair.ts";

export interface ContractInfo {
  name: string;
  abi: readonly unknown[];
  deployable: boolean;
  constructorInputs: readonly AbiParameter[];
  constructorPayable: boolean;
}

export interface Prepared {
  source: string;
  scenarioEth: string;
  conditions: Condition[];
  /** The conditions above that the caller did not ask for. Kestrel holds these to a stricter test (no payment). */
  guessed?: Condition[];
  /** Plain-words notes on what was added, returned to the caller. */
  notes: string[];
  /** Other ways to set the contract up, tried in order when this one cannot be deployed (after payment, so the caller still gets an answer). */
  fallbacks?: Prepared[];
  /** True for the API's own setup (it ignores the caller's Scenario). Also tried when the caller's setup finds nothing. */
  ownSetup?: boolean;
  /** The contract this setup deploys and scans; null when the caller's own Scenario decides (its target()). */
  target?: string | null;
}

/** Why a source cannot be scanned, as a fixed code: logs keep this, never the message (it can quote the source). */
export type PrepareReason = "does-not-compile" | "exploit-does-not-compile" | "compiler-failed" | "no-deployable-contract" | "unknown-target";

export class PrepareError extends Error {
  reason: PrepareReason;
  constructor(reason: PrepareReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

const NO_OP_EXPLOIT = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract Exploit { function run(address) external {} }\n";
const PLACEHOLDER_SCENARIO = "\ncontract Scenario { function target() external view returns (address) { return address(0); } }\n";
const DEFAULT_SCENARIO_ETH = "10";
// Every bytesN and every integer width, as in surface.ts.
const INT_WIDTH = "(8|16|24|32|40|48|56|64|72|80|88|96|104|112|120|128|136|144|152|160|168|176|184|192|200|208|216|224|232|240|248|256)";
const FILLABLE = new RegExp("^(address|bool|string|bytes|bytes([1-9]|[12][0-9]|3[0-2])|u?int" + INT_WIDTH + "?)$");

export const hasScenario = (source: string) => /\bcontract\s+Scenario\b/.test(source);

/**
 * Which Solidity syntax the setup code must use. Foundry compiles the target with the newest
 * compiler its pragma allows, so `^0.4.19` means 0.4.26 and `^0.5.0` means 0.5.17. Those older
 * compilers do not know `call{value: ...}` (0.6+), and 0.4's low-level call returns only a bool.
 * Versions before 0.4.22 (no `constructor`, no `abi.encodeWithSignature`) are not supported.
 * 0.6 takes `call{value: ...}` (from 0.6.2) but still requires `public` on a constructor; 0.6.0 and
 * 0.6.1 are not supported.
 */
export type SolidityDialect = "0.4" | "0.5" | "0.6" | "modern";
export function solidityDialect(source: string): SolidityDialect {
  // A flattened source has one pragma per original file and all of them must hold, so the strictest
  // decides (UniswapV2Router02 starts with an interface's ">=0.5.0" before its own "=0.6.6").
  const order: SolidityDialect[] = ["0.4", "0.5", "0.6", "modern"];
  // forge flatten also merges them into one line ("=0.6.6 >=0.5.0 >=0.6.0"): each constraint counts,
  // the strictest wins; across "||" alternatives the newest wins.
  const lowest = (list: SolidityDialect[]) => list.reduce((low, d) => (order.indexOf(d) < order.indexOf(low) ? d : low), "modern" as SolidityDialect);
  const highest = (list: SolidityDialect[]) => list.reduce((high, d) => (order.indexOf(d) > order.indexOf(high) ? d : high), "0.4" as SolidityDialect);
  const ofPragma = (pragma: string) => highest(pragma.split("||").map((alternative) => lowest((alternative.match(/[<>=^~]*\s*\d+\.\d+(?:\.\d+)?/g) ?? []).map((part) => pragmaDialect(part.replace(/\s+/g, ""))))));
  return lowest([...source.matchAll(/pragma\s+solidity\s+([^;]+);/g)].map((m) => ofPragma(m[1])));
}

function pragmaDialect(pragma: string): SolidityDialect {
  const upper = pragma.match(/<=?\s*0\.(\d+)\.(\d+)/);
  if (upper) {
    const minor = Number(upper[1]);
    const exclusive = !pragma.includes("<=") && Number(upper[2]) === 0;
    const highest = exclusive ? minor - 1 : minor;
    if (highest <= 4) return "0.4";
    if (highest === 5) return "0.5";
    if (highest === 6) return "0.6";
    return "modern";
  }
  // Caret or an exact version: the minor version is fixed. ">=0.4.x" alone allows the newest compiler.
  const fixed = pragma.match(/^\s*(\^|=)?\s*0\.(\d+)\./);
  if (fixed && !/>/.test(pragma)) {
    if (fixed[2] === "4") return "0.4";
    if (fixed[2] === "5") return "0.5";
    if (fixed[2] === "6") return "0.6";
  }
  return "modern";
}

/** Sends ETH as `{value: v}` (0.6.2 and later) rather than `.value(v)`. */
const braceValue = (dialect: SolidityDialect) => dialect === "modern" || dialect === "0.6";

/** `target.call(data)` with an optional value, in the dialect's syntax. */
const lowLevelCall = (target: string, data: string, value: string | undefined, dialect: SolidityDialect) =>
  braceValue(dialect) ? `${target}.call${value ? `{value: ${value}}` : ""}(${data})` : `${target}.call${value ? `.value(${value})` : ""}(${data})`;

/** Assigns the success flag of a low-level call: 0.4's call returns only a bool. */
const assignCall = (flag: string, call: string, dialect: SolidityDialect) => (dialect === "0.4" ? `${flag} = ${call};` : `(${flag}, ) = ${call};`);
const declareCall = (flag: string, call: string, dialect: SolidityDialect) => (dialect === "0.4" ? `bool ${flag} = ${call};` : `(bool ${flag}, ) = ${call};`);

/** Names declared with `library` in the source (comments and strings stripped first, roughly). */
export function librariesIn(source: string): Set<string> {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "").replace(/"(?:[^"\\\n]|\\.)*"/g, "\"\"");
  return new Set([...code.matchAll(/\blibrary\s+([A-Za-z_]\w*)/g)].map((m) => m[1]));
}

/**
 * Library functions declared public or external, made internal, so the compiler inlines them into the
 * contract instead of leaving a link placeholder in its bytecode. A verified contract that uses an
 * external library (DexRouter, 2026-12-22) is deployed on chain with the library at a fixed address;
 * a scan deploys from source with no library there, so the unlinked bytecode could not be sent at all.
 * Calling a library function inline or by delegatecall runs the same code in the same storage, with
 * the same msg.sender. Returns the source and how many functions were changed.
 */
export function inlineLibraryFunctions(source: string): { source: string; changed: number } {
  // Same length as the source, with comments and strings blanked, so positions match.
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, (m) => m.replace(/[^\n]/g, " "));
  const edits: number[] = [];
  for (const lib of code.matchAll(/\blibrary\s+[A-Za-z_]\w*\s*\{/g)) {
    // The library body: from its opening brace to the matching closing one.
    let depth = 0;
    let end = lib.index! + lib[0].length - 1;
    for (; end < code.length; end++) {
      if (code[end] === "{") depth++;
      else if (code[end] === "}" && --depth === 0) break;
    }
    const body = code.slice(lib.index!, end);
    for (const fn of body.matchAll(/\bfunction\s+[A-Za-z_]\w*\s*\(/g)) {
      // Skip the parameter list (it may hold function types with their own visibility), then read the
      // header up to "returns", the body or the semicolon.
      let i = lib.index! + fn.index! + fn[0].length;
      for (let parens = 1; i < end && parens > 0; i++) {
        if (code[i] === "(") parens++;
        else if (code[i] === ")") parens--;
      }
      const tail = code.slice(i, end);
      const stop = tail.search(/\breturns\b|[{;]/);
      const visibility = /\b(public|external)\b/.exec(stop < 0 ? tail : tail.slice(0, stop));
      if (visibility) edits.push(i + visibility.index, visibility[0].length);
    }
  }
  let out = source;
  for (let k = edits.length - 2; k >= 0; k -= 2) out = out.slice(0, edits[k]) + "internal" + out.slice(edits[k] + edits[k + 1]);
  return { source: out, changed: edits.length / 2 };
}

/**
 * A proxy's implementation, made scannable on its own. Behind a proxy, the implementation's constructor
 * runs once for the bare implementation and its usual `_disableInitializers();` locks only that copy; the
 * proxy's storage is set up through `initialize(...)`. Deployed fresh, the lock would make the Scenario's
 * own initialize() revert and leave the contract unset (no owner, no roles), so the scan would test a
 * state that never exists behind the proxy. The call is commented out (not the function), so the
 * Scenario initializes it as the deployer, once, as the proxy did. Returns the source and how many calls
 * were taken out.
 */
export function asProxyImplementation(source: string): { source: string; removed: number } {
  // Comments and strings are matched first and kept as they are: OpenZeppelin's own Initializable docs
  // show `_disableInitializers();` inside a /** */ comment, and a new comment there would end it early.
  let removed = 0;
  const out = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\b_disableInitializers\s*\(\s*\)\s*;/g, (match) => {
    if (!match.startsWith("_disableInitializers")) return match;
    removed++;
    return `{} /* scan: behind a proxy, _disableInitializers() not called here */`;
  });
  return { source: out, removed };
}

/** Compiles the source (with a placeholder Scenario if it has none) and lists its contracts. */
export async function inspectSource(source: string): Promise<ContractInfo[]> {
  // viaIrRetry: big live contracts (routers, aggregators) only build with the IR pipeline.
  const compiled = await compile(hasScenario(source) ? source : source + PLACEHOLDER_SCENARIO, NO_OP_EXPLOIT, undefined, { viaIrRetry: true });
  try {
    if (!compiled.ok) {
      if (compiled.reason === "target") throw new PrepareError("does-not-compile", `the contract does not compile: ${compiled.message}`);
      throw new PrepareError(compiled.reason === "exploit" ? "exploit-does-not-compile" : "compiler-failed", compiled.message);
    }
    const dir = path.join(compiled.workdir, "out", "Target.sol");
    // A library has bytecode in its artifact but cannot be created with `new`: never a target or a helper.
    // (Standard OpenZeppelin proxies pull in StorageSlot, Address and ERC1967Utils; on 2026-12-21 a tie
    // made StorageSlot the target of every proxy in the chain scan.)
    const libraries = librariesIn(source);
    const contracts: ContractInfo[] = [];
    for (const file of await readdir(dir)) {
      const json = JSON.parse(await readFile(path.join(dir, file), "utf8"));
      const abi = (json.abi ?? []) as { type: string; inputs?: AbiParameter[]; stateMutability?: string }[];
      const ctor = abi.find((item) => item.type === "constructor");
      contracts.push({
        name: file.replace(/\.json$/, ""),
        abi,
        deployable: typeof json.bytecode?.object === "string" && json.bytecode.object.length > 2 && !libraries.has(file.replace(/\.json$/, "")),
        constructorInputs: ctor?.inputs ?? [],
        constructorPayable: ctor?.stateMutability === "payable",
      });
    }
    return contracts;
  } finally {
    await removeWorkdir(compiled.workdir);
  }
}

const stateChanging = (abi: readonly unknown[]) =>
  (abi as AbiFunction[]).filter((item) => item.type === "function" && (item.stateMutability === "nonpayable" || item.stateMutability === "payable"));

/** The contract type a constructor input expects ("contract Token" -> "Token"), if any. */
const contractType = (input: AbiParameter) => ((input as { internalType?: string }).internalType ?? "").match(/^contract (\w+)$/)?.[1];
/** The Solidity name of a struct input ("struct PonsV2LauncherToken.Socials" -> "PonsV2LauncherToken.Socials"), if any. */
const structType = (input: AbiParameter) => (input.type === "tuple" ? ((input as { internalType?: string }).internalType ?? "").match(/^struct ([\w.]+)$/)?.[1] : undefined);
const components = (input: AbiParameter) => ((input as { components?: readonly AbiParameter[] }).components ?? []);
/** A constructor array of a simple value type ("uint8[]", "address[3]"): its element type and length
 *  (one element for a dynamic array). string[] and bytes[] are left out: before 0.8 they need ABI coder v2. */
const ARRAY = /^(address|bool|bytes([1-9]|[12][0-9]|3[0-2])|u?int(8|16|24|32|40|48|56|64|72|80|88|96|104|112|120|128|136|144|152|160|168|176|184|192|200|208|216|224|232|240|248|256)?)\[([1-8])?\]$/;
const arrayOf = (input: AbiParameter): { element: string; length: number; fixed: boolean } | undefined => {
  const match = ARRAY.exec(input.type);
  return match ? { element: match[1], length: match[4] ? Number(match[4]) : 1, fixed: match[4] !== undefined } : undefined;
};
/** An input we can fill: a simple value, another contract from the same source, a struct of those
 *  (Pons launcher tokens take their socials as a struct), or a constructor array of a simple value type
 *  (PythOracle takes its expected properties as uint8[]). */
const fillable = (input: AbiParameter): boolean =>
  FILLABLE.test(input.type) || contractType(input) !== undefined || arrayOf(input) !== undefined || (structType(input) !== undefined && components(input).length > 0 && components(input).every(fillable));

/**
 * The contract to attack when the source has no Scenario. A contract that takes other contracts in
 * its constructor (a vault taking its token) is usually the one holding value, so it wins; then the
 * one with the most state-changing functions; ties go to the contract declared last.
 *
 * `wanted`: the contract the caller named (a scan by address passes the verified contract's name).
 * Then that contract is the target or nothing is: a flattened source holds many deployable contracts
 * (helpers, adapters, bases), and scanning another one while the answer names this one would report a
 * check that never happened (live 2026-12-22: USDG's scan deployed SupplyControl).
 */
export function pickTarget(contracts: ContractInfo[], wanted?: string): ContractInfo {
  if (wanted !== undefined) {
    const named = contracts.find((c) => c.name === wanted && c.name !== "Scenario");
    // Each refusal lists what the caller can name instead, so a wrong guess costs one round trip.
    const choices = deployableNames(contracts);
    const hint = choices.length ? `. Contracts in the source that the scan can deploy: ${choices.join(", ")}` : ". No contract in the source can be deployed on its own";
    if (!named) throw new PrepareError("unknown-target", `the source has no contract named ${wanted}, so it was not scanned${hint}`);
    if (!named.deployable) throw new PrepareError("no-deployable-contract", `${wanted} is abstract, an interface or a library, so it cannot be deployed on its own to scan${hint}`);
    if (!named.constructorInputs.every(fillable)) throw new PrepareError("no-deployable-contract", `${wanted}'s constructor takes arguments of types the scan cannot fill (arrays or other complex types), so it was not deployed${hint}`);
    return named;
  }
  const candidates = contracts
    .filter((c) => c.name !== "Scenario" && c.deployable && c.constructorInputs.every(fillable))
    .map((c, index) => ({ c, index, score: c.constructorInputs.filter((input) => contractType(input)).length * 100 + stateChanging(c.abi).length }));
  if (candidates.length === 0) throw new PrepareError("no-deployable-contract", "no contract in the source can be deployed on its own (abstract contracts, interfaces, or constructor arguments of complex types)");
  candidates.sort((a, b) => b.score - a.score || b.index - a.index);
  return candidates[0].c;
}

/** Names a caller may pass as the target: deployable on their own, with a constructor the scan can fill. At most 30, in source order. */
export function deployableNames(contracts: ContractInfo[]): string[] {
  return contracts.filter((c) => c.name !== "Scenario" && c.deployable && c.constructorInputs.every(fillable)).map((c) => c.name).slice(0, 30);
}

function argumentFor(input: AbiParameter, index: number, deployed: Map<string, string> = new Map()): string {
  const wanted = contractType(input);
  if (wanted) return deployed.get(wanted) ?? `${wanted}(address(this))`;
  const struct = structType(input);
  if (struct) return `${struct}(${components(input).map((part, k) => argumentFor(part, index * 10 + k, deployed)).join(", ")})`;
  const type = input.type;
  if (type === "address") return "address(this)";
  if (type === "bool") return "true";
  if (type === "string") return `"Enclaus scan ${index}"`;
  if (type === "bytes") return 'bytes("")';
  // Unguessable: a fixed small value here would be one an exploit could simply guess.
  if (type === "bytes32") return `keccak256(abi.encodePacked("enclaus-scan-secret", block.timestamp, uint256(${index})))`;
  // A shorter bytesN keeps the first bytes of the same unguessable hash (an explicit conversion every dialect accepts).
  if (/^bytes\d+$/.test(type)) return `${type}(keccak256(abi.encodePacked("enclaus-scan-secret", block.timestamp, uint256(${index}))))`;
  // Large enough to look like a real supply or cap, small enough to fit the type.
  const bits = Number(type.replace(/^u?int/, "") || "256");
  if (type.startsWith("uint")) return bits >= 128 ? `${type}(1000000 ether)` : `${type}(100)`;
  return `${type}(100)`;
}

const callWith = (target: string, fn: AbiFunction, value: string | undefined, dialect: SolidityDialect) => {
  const signature = `${fn.name}(${fn.inputs.map((input) => input.type).join(",")})`;
  const values = fn.inputs.map((input, i) => argumentFor({ ...input, internalType: undefined } as AbiParameter, i));
  return lowLevelCall(target, `abi.encodeWithSignature(${JSON.stringify(signature)}${values.map((v) => `, ${v}`).join("")})`, value, dialect);
};

const signatures = (abi: readonly unknown[]) =>
  (abi as AbiFunction[]).filter((item) => item.type === "function").map((fn) => `${fn.name}(${fn.inputs.map((input) => input.type).join(",")})`);

/**
 * Contracts in the source that the target only talks to, such as a Log or LogFile: deployable without
 * arguments and not a base of the target (every function of a base also shows up in the target's ABI).
 * Old contracts take them as a plain `address` (constructor or setter); without a real one there, the
 * target reverts on every call that uses it, and nothing about it can be tested.
 */
export function helperContracts(target: ContractInfo, contracts: ContractInfo[]): ContractInfo[] {
  const targetSignatures = new Set(signatures(target.abi));
  return contracts.filter(
    (c) => c !== target && c.name !== "Scenario" && c.deployable && c.constructorInputs.length === 0 && signatures(c.abi).some((signature) => !targetSignatures.has(signature)),
  );
}

// Address inputs that are people or money, never a helper contract, unless the name says so.
const NOT_A_HELPER = /owner|admin|wallet|beneficiary|recipient|creator|treasury|fee|token|to$/i;

/** The helper an address input or setter name points to: by name (`_log` -> Log, `SetLogFile` -> LogFile),
 *  or the only helper there is when `allowSingle` and the name does not look like a person or a token. */
export function helperFor(hint: string, helpers: ContractInfo[], allowSingle: boolean): ContractInfo | undefined {
  const word = hint.replace(/^_+/, "").replace(/^set_?/i, "").toLowerCase();
  if (word.length >= 3) {
    // Exact name first, then the longest name that overlaps ("logfile" picks LogFile over Log).
    const named = helpers
      .filter((c) => c.name.toLowerCase().includes(word) || word.includes(c.name.toLowerCase()))
      .sort((a, b) => Number(b.name.toLowerCase() === word) - Number(a.name.toLowerCase() === word) || b.name.length - a.name.length);
    if (named.length) return named[0];
  }
  return allowSingle && helpers.length === 1 && !NOT_A_HELPER.test(hint) ? helpers[0] : undefined;
}

/** The Scenario's constructor header: 0.4 and 0.5 require a visibility. */
const constructorHeader = (dialect: SolidityDialect) => (dialect === "modern" ? "constructor() payable {" : "constructor() public payable {");

/**
 * How the Scenario fills constructor arguments. "plain" first; the others are fallbacks, tried only when
 * the plain setup reverts (chain scan, 2026-12-23):
 * - "small": every integer is 1. A fee share or a basis-point argument has a maximum, and 100 (or
 *   1,000,000 ether) is over it (PonsLaunchLocker: share > 50 reverts).
 * - "stubs": as "small", and an address argument that is not an owner or a recipient gets a stub
 *   contract that answers any call with zeros, rather than the Scenario, which has no code while its
 *   constructor runs (Seaport and PitBoysMine call theirs from the constructor). 0.6 and later only.
 */
export type ScenarioSetup = "plain" | "small" | "stubs";

/** Address arguments that name a person or a role: these stay the Scenario (the deployer), never a stub. */
const PERSONAL_ADDRESS = /owner|admin|govern|recipient|receiver|treasury|beneficiary|signer|guardian|operator|manager|minter|fee|wallet|dev|team|to$/i;

/** Answers any call (and any ETH) with 256 zero bytes from fresh memory, which decodes as zero, false or the zero address. */
const STUB = `

// Added by the Enclaus scan API: stands in for a contract the target calls from its constructor.
contract EnclausScanStub {
    fallback() external payable {
        assembly { return(mload(0x40), 256) }
    }
}
`;

/**
 * A Scenario that deploys `target` and the contracts its constructor needs (the deployer is the
 * Scenario, not the attacker), does the target's usual setup, gives it some of any token the
 * Scenario can mint, and gives it the scenario's ETH as other users' funds.
 */
export function scenarioFor(target: ContractInfo, contracts: ContractInfo[] = [target], dialect: SolidityDialect = "modern", setup: ScenarioSetup = "plain"): string {
  const stubs = setup === "stubs" && (dialect === "modern" || dialect === "0.6");
  let stubUsed = false;
  /** A constructor argument under the chosen setup. */
  const constructorArgument = (input: AbiParameter, index: number, deployed: Map<string, string>): string => {
    if (setup !== "plain" && /^u?int\d*$/.test(input.type) && !contractType(input)) return `${input.type}(1)`;
    if (stubs && input.type === "address" && !contractType(input) && !PERSONAL_ADDRESS.test(input.name ?? "")) {
      stubUsed = true;
      return "address(stub)";
    }
    return argumentFor(input, index, deployed);
  };
  const byName = new Map(contracts.map((c) => [c.name, c]));
  const order: ContractInfo[] = [];
  const visit = (c: ContractInfo, depth: number) => {
    if (depth > 6 || order.includes(c)) return;
    for (const input of c.constructorInputs) {
      const dep = byName.get(contractType(input) ?? "");
      if (dep && dep !== c && dep.deployable && dep.constructorInputs.every(fillable)) visit(dep, depth + 1);
    }
    order.push(c);
  };
  visit(target, 0);

  const deployed = new Map<string, string>();
  const lines: string[] = [];
  // Helper contracts the target takes as a plain address (constructor input or `set...(address)`).
  const helpers = helperContracts(target, contracts);
  const constructorHelpers = target.constructorInputs.map((input) => (input.type === "address" ? helperFor(input.name ?? "", helpers, true) : undefined));
  const setters = stateChanging(target.abi)
    .filter((fn) => /^set/i.test(fn.name) && fn.inputs.length === 1 && fn.inputs[0].type === "address")
    .map((fn) => ({ fn, helper: helperFor(fn.name, helpers, false) }))
    .filter((s): s is { fn: AbiFunction; helper: ContractInfo } => s.helper !== undefined);
  const helperVariables = new Map<string, string>();
  for (const helper of new Set([...constructorHelpers, ...setters.map((s) => s.helper)])) {
    if (!helper || order.includes(helper)) continue;
    const variable = `h${helperVariables.size}`;
    lines.push(`        ${helper.name} ${variable} = new ${helper.name}();`);
    helperVariables.set(helper.name, variable);
  }
  order.forEach((c, i) => {
    const variable = `c${i}`;
    const args = c.constructorInputs
      .map((input, k) => {
        if (c === target && constructorHelpers[k] && helperVariables.has(constructorHelpers[k].name)) return `address(${helperVariables.get(constructorHelpers[k].name)})`;
        // An array needs its own memory variable, declared before the contract is created.
        const array = arrayOf(input);
        if (!array) return constructorArgument(input, k, deployed);
        const name = `a${i}_${k}`;
        const element = { ...input, type: array.element, internalType: undefined } as AbiParameter;
        lines.push(array.fixed ? `        ${input.type} memory ${name};` : `        ${input.type} memory ${name} = new ${array.element}[](${array.length});`);
        for (let n = 0; n < array.length; n++) lines.push(`        ${name}[${n}] = ${constructorArgument(element, k * 10 + n, deployed)};`);
        return name;
      })
      .join(", ");
    const payable = c === target && c.constructorPayable;
    // 0.4 and 0.5 send ETH with a constructor as `new C.value(v)(args)`.
    const creation = !payable ? `new ${c.name}(${args})` : braceValue(dialect) ? `new ${c.name}{value: msg.value}(${args})` : `new ${c.name}.value(msg.value)(${args})`;
    lines.push(`        ${c.name} ${variable} = ${creation};`);
    deployed.set(c.name, variable);
  });
  lines.push(`        deployed = address(${deployed.get(target.name)});`);
  // Point setters at the helpers, as the deployer would (they are usually owner-only; the Scenario is the owner).
  for (const { fn, helper } of setters) {
    const variable = helperVariables.get(helper.name);
    if (!variable) continue;
    const call = lowLevelCall("deployed", `abi.encodeWithSignature(${JSON.stringify(`${fn.name}(address)`)}, address(${variable}))`, undefined, dialect);
    lines.push(`        { ${declareCall("done", call, dialect)} done; }`);
  }

  // Usual setup by the deployer (initialize / init / setUp, once), so an uninitialized contract is
  // not reported as "anyone can take it"; a setup that can be called again is still found.
  for (const fn of stateChanging(target.abi).filter((f) => /^(initialize|init|setUp|setup)$/i.test(f.name) && f.inputs.every((input) => FILLABLE.test(input.type)))) {
    lines.push(`        { ${declareCall("done", callWith("deployed", fn, undefined, dialect), dialect)} done; }`);
  }
  // Tokens the target can hold: mint some to it from any helper token the Scenario deployed.
  for (const c of order.filter((c) => c !== target)) {
    const mint = stateChanging(c.abi).find((f) => f.name === "mint" && f.inputs.length === 2 && f.inputs[0].type === "address" && f.inputs[1].type === "uint256");
    if (mint) lines.push(`        { ${declareCall("done", lowLevelCall(`address(${deployed.get(c.name)})`, 'abi.encodeWithSignature("mint(address,uint256)", deployed, uint256(1000 ether))', undefined, dialect), dialect)} done; }`);
  }
  // ETH as other users' funds: payable constructor took it; otherwise a payable function without
  // arguments, then one with simple arguments (deposit(address) and the like), then a plain transfer.
  if (!target.constructorPayable) lines.push(...fundingLines(target.abi, dialect));
  // The stub is deployed first, so every constructor above can call it.
  if (stubUsed) lines.unshift("        EnclausScanStub stub = new EnclausScanStub();");
  return `${stubUsed ? STUB : ""}

// Added by the Enclaus scan API: deploys ${target.name}${order.length > 1 ? ` (and ${order.filter((c) => c !== target).map((c) => c.name).join(", ")})` : ""}, does its usual setup and gives it the scenario's funds.
contract Scenario {
    address private deployed;

    ${constructorHeader(dialect)}
${lines.join("\n")}
    }

    function target() external view returns (address) {
        return deployed;
    }
}
`;
}

/** Solidity lines that pass the Scenario's ETH to `deployed`: a payable function without arguments,
 *  then one with simple arguments (deposit(address) and the like), then a plain transfer. */
function fundingLines(abi: readonly unknown[], dialect: SolidityDialect = "modern"): string[] {
  const seen = new Set<string>();
  const payable = stateChanging(abi)
    .filter((f) => f.stateMutability === "payable" && f.inputs.every((input) => FILLABLE.test(input.type)))
    .filter((f) => {
      const signature = `${f.name}(${f.inputs.map((input) => input.type).join(",")})`;
      return seen.has(signature) ? false : (seen.add(signature), true);
    });
  payable.sort((a, b) => a.inputs.length - b.inputs.length);
  const lines = ["        if (msg.value > 0) {", "            bool ok;"];
  for (const fn of payable) lines.push(`            if (!ok) ${assignCall("ok", callWith("deployed", fn, "msg.value", dialect), dialect)}`);
  lines.push(`            if (!ok) ${assignCall("ok", lowLevelCall("deployed", '""', "msg.value", dialect), dialect)}`, "        }");
  return lines;
}

/**
 * The caller wrote their own Scenario, but its constructor is not payable, so sending it the
 * scenario's ETH would revert the deployment. Rename it to CallerScenario and wrap it: our payable
 * Scenario deploys theirs, takes its target, and passes the ETH on the same way as scenarioFor.
 * The ETH paths come from every contract's payable functions, since which one the caller's Scenario
 * deploys is only known at run time.
 */
export function wrapCallerScenario(source: string, contracts: ContractInfo[]): string {
  const dialect = solidityDialect(source);
  const renamed = source.replace(/\bcontract\s+Scenario\b/, "contract CallerScenario");
  const abi = contracts.filter((c) => c.name !== "Scenario" && c.deployable).flatMap((c) => c.abi);
  return `${renamed}

// Added by the Enclaus scan API: the caller's Scenario (now CallerScenario) has a constructor that
// does not take ETH, so this one deploys it and gives its target the scenario's funds.
contract Scenario {
    address private deployed;

    ${constructorHeader(dialect)}
        deployed = new CallerScenario().target();
${fundingLines(abi, dialect).join("\n")}
    }

    function target() external view returns (address) {
        return deployed;
    }
}
`;
}

/** A zero-arg getter that returns an address, and whether it is a constant (a `pure` getter, so not a role). */
const addressViews = (abi: readonly unknown[]): { getter: string; constant: boolean }[] =>
  (abi as AbiFunction[])
    .filter((fn) => fn.type === "function" && (fn.stateMutability === "view" || fn.stateMutability === "pure") && fn.inputs.length === 0 && fn.outputs.length === 1 && fn.outputs[0].type === "address")
    .map((fn) => ({ getter: `${fn.name}()`, constant: fn.stateMutability === "pure" }));

const hasBalanceOf = (abi: readonly unknown[]) =>
  (abi as AbiFunction[]).some((fn) => fn.type === "function" && fn.name === "balanceOf" && fn.inputs.length === 1 && fn.inputs[0].type === "address");

const TOKEN_GETTER = /^(token|asset|underlying|stakingToken|rewardToken|want)\(\)$/i;
// Well-known non-role placeholders (a native-token sentinel, the zero/burn address): "becoming" one is meaningless.
const PLACEHOLDER_GETTER = /^(eth|weth|native|native_?token|zero|dead|burn)\(\)$/i;

/** The caller's condition first, then the likely ones for these contracts, without duplicates. */
export function likelyConditions(given: Condition | null, contracts: ContractInfo[]): Condition[] {
  const abis = contracts.filter((c) => c.name !== "Scenario").map((c) => c.abi);
  const list: Condition[] = [];
  const seen = new Set<string>();
  const add = (condition: Condition) => {
    const key = JSON.stringify(condition);
    try {
      validateCondition(condition);
    } catch {
      return;
    }
    if (!seen.has(key)) {
      seen.add(key);
      list.push(condition);
    }
  };
  if (given) add(given);
  add({ template: "funds-leave", asset: { kind: "eth" } });
  if (abis.some(hasBalanceOf)) add({ template: "funds-leave", asset: { kind: "erc20" } });
  // Dedupe getters across contracts; a getter counts as constant only if every contract exposes it as pure.
  const getters = new Map<string, boolean>();
  for (const { getter, constant } of abis.flatMap(addressViews)) getters.set(getter, (getters.get(getter) ?? true) && constant);
  for (const [getter, constant] of getters) {
    if (TOKEN_GETTER.test(getter)) add({ template: "funds-leave", asset: { kind: "erc20", getter } });
    // A constant address (e.g. a native-ETH sentinel) or a known placeholder is not a role that can be taken.
    else if (!constant && !PLACEHOLDER_GETTER.test(getter)) add({ template: "role-taken", getter });
  }
  return list.slice(0, 12);
}

/** Everything a scan needs, from a forgiving request. Throws PrepareError when nothing can be scanned. */
export async function prepareScan(request: { source: string; scenarioEth?: string; condition?: Condition | null; /** See pickTarget: the only contract to deploy. */ targetName?: string }): Promise<Prepared> {
  const notes: string[] = [];
  // The source as sent first, then repairs of common mangling (fences, escaped or lost line breaks):
  // the first one that compiles is scanned. If none does, the error is the one for the source as sent.
  let sent = request.source;
  let contracts: ContractInfo[] | null = null;
  let firstError: unknown = null;
  for (const candidate of sourceCandidates(request.source)) {
    try {
      contracts = await inspectSource(candidate.source);
      sent = candidate.source;
      if (candidate.note) notes.push(candidate.note);
      break;
    } catch (error) {
      if (!(error instanceof PrepareError)) throw error;
      firstError ??= error;
    }
  }
  if (!contracts) throw firstError;
  // External library functions leave a link placeholder the scan cannot deploy: inline them, if the
  // result still compiles (otherwise keep the source as sent and let the setup report what happens).
  const inlined = inlineLibraryFunctions(sent);
  if (inlined.changed > 0) {
    try {
      contracts = await inspectSource(inlined.source);
      sent = inlined.source;
      notes.push(`The source calls ${inlined.changed} public or external library function${inlined.changed === 1 ? "" : "s"}; the scan made them internal so they are compiled into the contract (deployed from source, no library is linked).`);
    } catch (error) {
      if (!(error instanceof PrepareError)) throw error;
    }
  }
  let source = sent;
  let chosen: string | null = null;
  const fallbackSources: { source: string; note: string; ownSetup?: boolean; target: string | null }[] = [];
  if (!hasScenario(source)) {
    const target = pickTarget(contracts, request.targetName);
    chosen = target.name;
    const dialect = solidityDialect(source);
    const plainScenario = scenarioFor(target, contracts, dialect);
    source += plainScenario;
    notes.push(`The source had no Scenario contract, so the scan deployed ${target.name} itself${target.constructorInputs.length ? " with simple constructor values" : ""}.`);
    const others = request.targetName === undefined ? deployableNames(contracts).filter((name) => name !== target.name) : [];
    if (others.length) notes.push(`The source holds other contracts the scan could deploy (${others.slice(0, 10).join(", ")}${others.length > 10 ? ", ..." : ""}); Kestrel picked ${target.name}. To check another one, send its name in the target field.`);
    // Tried only when this setup reverts: small numbers, then stubs for addresses the constructor calls.
    let previous = plainScenario;
    for (const [setup, note] of [
      ["small", `The setup with simple constructor values reverted, so the scan deployed ${target.name} with every number set to 1 (some arguments have a maximum).`],
      ["stubs", `The setup with simple constructor values reverted, so the scan deployed ${target.name} with numbers set to 1 and a stub contract for the addresses its constructor calls.`],
    ] as const) {
      const scenario = scenarioFor(target, contracts, dialect, setup);
      if (scenario !== previous) fallbackSources.push({ source: sent + scenario, note, target: target.name });
      previous = scenario;
    }
  } else {
    // A named target must exist even when the caller's Scenario does the deploying (it is also the target of our own fallback setup).
    if (request.targetName !== undefined) pickTarget(contracts, request.targetName);
    const caller = contracts.find((c) => c.name === "Scenario");
    if (caller && !caller.constructorPayable && caller.constructorInputs.length === 0) {
      source = wrapCallerScenario(source, contracts);
      notes.push("Your Scenario's constructor does not take ETH, so the scan deployed it as it is and then gave its target the scenario's ETH.");
    } else if (caller && caller.constructorInputs.length === 0) {
      fallbackSources.push({ source: wrapCallerScenario(source, contracts), note: "Your Scenario could not be deployed with the scenario's ETH, so the scan deployed it without ETH and then gave its target the ETH.", target: null });
    }
    // Last resort: set the contract up ourselves, ignoring the caller's Scenario (kept, unused, as CallerScenario).
    try {
      const target = pickTarget(contracts, request.targetName);
      const renamed = sent.replace(/\bcontract\s+Scenario\b/, "contract CallerScenario");
      fallbackSources.push({ source: renamed + scenarioFor(target, contracts, solidityDialect(sent)), note: `Your Scenario could not be deployed, or found nothing, so the scan deployed ${target.name} itself instead.`, ownSetup: true, target: target.name });
    } catch {
      // nothing deployable on its own: no fallback
    }
  }
  let scenarioEth = request.scenarioEth ?? "0";
  if (!(Number(scenarioEth) > 0)) {
    scenarioEth = DEFAULT_SCENARIO_ETH;
    notes.push(`No ETH was given for the scenario, so it started with ${DEFAULT_SCENARIO_ETH} ETH (other users' funds to protect).`);
  }
  const conditions = likelyConditions(request.condition ?? null, contracts);
  const asked = request.condition ? JSON.stringify(request.condition) : null;
  const guessed = conditions.filter((c) => JSON.stringify(c) !== asked);
  if (conditions.length > 1) notes.push(`Checked ${conditions.length} ways the contract could be broken, starting with the one asked for.`);
  const fallbacks = fallbackSources.map((f) => ({ source: f.source, scenarioEth, conditions, guessed, notes: [f.note, ...notes.filter((n) => !n.startsWith("Your Scenario"))], target: f.target, ...(f.ownSetup ? { ownSetup: true } : {}) }));
  return { source, scenarioEth, conditions, guessed, notes, target: chosen, ...(fallbacks.length ? { fallbacks } : {}) };
}
