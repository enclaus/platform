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
}

/** Why a source cannot be scanned, as a fixed code: logs keep this, never the message (it can quote the source). */
export type PrepareReason = "does-not-compile" | "exploit-does-not-compile" | "compiler-failed" | "no-deployable-contract";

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
const FILLABLE = /^(address|bool|string|bytes|bytes32|u?int(8|16|32|64|128|256)?)$/;

export const hasScenario = (source: string) => /\bcontract\s+Scenario\b/.test(source);

/**
 * Which Solidity syntax the setup code must use. Foundry compiles the target with the newest
 * compiler its pragma allows, so `^0.4.19` means 0.4.26 and `^0.5.0` means 0.5.17. Those older
 * compilers do not know `call{value: ...}` (0.6+), and 0.4's low-level call returns only a bool.
 * Versions before 0.4.22 (no `constructor`, no `abi.encodeWithSignature`) are not supported.
 */
export type SolidityDialect = "0.4" | "0.5" | "modern";
export function solidityDialect(source: string): SolidityDialect {
  const pragma = source.match(/pragma\s+solidity\s+([^;]+);/)?.[1] ?? "";
  const upper = pragma.match(/<=?\s*0\.(\d+)\.(\d+)/);
  if (upper) {
    const minor = Number(upper[1]);
    const exclusive = !pragma.includes("<=") && Number(upper[2]) === 0;
    const highest = exclusive ? minor - 1 : minor;
    if (highest <= 4) return "0.4";
    if (highest === 5) return "0.5";
    return "modern";
  }
  // Caret or an exact version: the minor version is fixed. ">=0.4.x" alone allows the newest compiler.
  const fixed = pragma.match(/^\s*(\^|=)?\s*0\.(\d+)\./);
  if (fixed && !/>/.test(pragma)) {
    if (fixed[2] === "4") return "0.4";
    if (fixed[2] === "5") return "0.5";
  }
  return "modern";
}

/** `target.call(data)` with an optional value, in the dialect's syntax. */
const lowLevelCall = (target: string, data: string, value: string | undefined, dialect: SolidityDialect) =>
  dialect === "modern" ? `${target}.call${value ? `{value: ${value}}` : ""}(${data})` : `${target}.call${value ? `.value(${value})` : ""}(${data})`;

/** Assigns the success flag of a low-level call: 0.4's call returns only a bool. */
const assignCall = (flag: string, call: string, dialect: SolidityDialect) => (dialect === "0.4" ? `${flag} = ${call};` : `(${flag}, ) = ${call};`);
const declareCall = (flag: string, call: string, dialect: SolidityDialect) => (dialect === "0.4" ? `bool ${flag} = ${call};` : `(bool ${flag}, ) = ${call};`);

/** Compiles the source (with a placeholder Scenario if it has none) and lists its contracts. */
export async function inspectSource(source: string): Promise<ContractInfo[]> {
  const compiled = await compile(hasScenario(source) ? source : source + PLACEHOLDER_SCENARIO, NO_OP_EXPLOIT);
  try {
    if (!compiled.ok) {
      if (compiled.reason === "target") throw new PrepareError("does-not-compile", `the contract does not compile: ${compiled.message}`);
      throw new PrepareError(compiled.reason === "exploit" ? "exploit-does-not-compile" : "compiler-failed", compiled.message);
    }
    const dir = path.join(compiled.workdir, "out", "Target.sol");
    const contracts: ContractInfo[] = [];
    for (const file of await readdir(dir)) {
      const json = JSON.parse(await readFile(path.join(dir, file), "utf8"));
      const abi = (json.abi ?? []) as { type: string; inputs?: AbiParameter[]; stateMutability?: string }[];
      const ctor = abi.find((item) => item.type === "constructor");
      contracts.push({
        name: file.replace(/\.json$/, ""),
        abi,
        deployable: typeof json.bytecode?.object === "string" && json.bytecode.object.length > 2,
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
/** An input we can fill: a simple value, another contract from the same source, or a struct of those
 *  (Pons launcher tokens take their socials as a struct). Arrays are not filled. */
const fillable = (input: AbiParameter): boolean =>
  FILLABLE.test(input.type) || contractType(input) !== undefined || (structType(input) !== undefined && components(input).length > 0 && components(input).every(fillable));

/**
 * The contract to attack when the source has no Scenario. A contract that takes other contracts in
 * its constructor (a vault taking its token) is usually the one holding value, so it wins; then the
 * one with the most state-changing functions; ties go to the contract declared last.
 */
export function pickTarget(contracts: ContractInfo[]): ContractInfo {
  const candidates = contracts
    .filter((c) => c.name !== "Scenario" && c.deployable && c.constructorInputs.every(fillable))
    .map((c, index) => ({ c, index, score: c.constructorInputs.filter((input) => contractType(input)).length * 100 + stateChanging(c.abi).length }));
  if (candidates.length === 0) throw new PrepareError("no-deployable-contract", "no contract in the source can be deployed on its own (abstract contracts, interfaces, or constructor arguments of complex types)");
  candidates.sort((a, b) => b.score - a.score || b.index - a.index);
  return candidates[0].c;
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
 * A Scenario that deploys `target` and the contracts its constructor needs (the deployer is the
 * Scenario, not the attacker), does the target's usual setup, gives it some of any token the
 * Scenario can mint, and gives it the scenario's ETH as other users' funds.
 */
export function scenarioFor(target: ContractInfo, contracts: ContractInfo[] = [target], dialect: SolidityDialect = "modern"): string {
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
      .map((input, k) => (c === target && constructorHelpers[k] && helperVariables.has(constructorHelpers[k].name) ? `address(${helperVariables.get(constructorHelpers[k].name)})` : argumentFor(input, k, deployed)))
      .join(", ");
    const payable = c === target && c.constructorPayable;
    // 0.4 and 0.5 send ETH with a constructor as `new C.value(v)(args)`.
    const creation = !payable ? `new ${c.name}(${args})` : dialect === "modern" ? `new ${c.name}{value: msg.value}(${args})` : `new ${c.name}.value(msg.value)(${args})`;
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
  return `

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
export async function prepareScan(request: { source: string; scenarioEth?: string; condition?: Condition | null }): Promise<Prepared> {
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
  let source = sent;
  const fallbackSources: { source: string; note: string; ownSetup?: boolean }[] = [];
  if (!hasScenario(source)) {
    const target = pickTarget(contracts);
    source += scenarioFor(target, contracts, solidityDialect(source));
    notes.push(`The source had no Scenario contract, so the scan deployed ${target.name} itself${target.constructorInputs.length ? " with simple constructor values" : ""}.`);
  } else {
    const caller = contracts.find((c) => c.name === "Scenario");
    if (caller && !caller.constructorPayable && caller.constructorInputs.length === 0) {
      source = wrapCallerScenario(source, contracts);
      notes.push("Your Scenario's constructor does not take ETH, so the scan deployed it as it is and then gave its target the scenario's ETH.");
    } else if (caller && caller.constructorInputs.length === 0) {
      fallbackSources.push({ source: wrapCallerScenario(source, contracts), note: "Your Scenario could not be deployed with the scenario's ETH, so the scan deployed it without ETH and then gave its target the ETH." });
    }
    // Last resort: set the contract up ourselves, ignoring the caller's Scenario (kept, unused, as CallerScenario).
    try {
      const target = pickTarget(contracts);
      const renamed = sent.replace(/\bcontract\s+Scenario\b/, "contract CallerScenario");
      fallbackSources.push({ source: renamed + scenarioFor(target, contracts, solidityDialect(sent)), note: `Your Scenario could not be deployed, or found nothing, so the scan deployed ${target.name} itself instead.`, ownSetup: true });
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
  const fallbacks = fallbackSources.map((f) => ({ source: f.source, scenarioEth, conditions, guessed, notes: [f.note, ...notes.filter((n) => !n.startsWith("Your Scenario"))], ...(f.ownSetup ? { ownSetup: true } : {}) }));
  return { source, scenarioEth, conditions, guessed, notes, ...(fallbacks.length ? { fallbacks } : {}) };
}
