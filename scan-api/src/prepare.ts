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

export class PrepareError extends Error {}

const NO_OP_EXPLOIT = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract Exploit { function run(address) external {} }\n";
const PLACEHOLDER_SCENARIO = "\ncontract Scenario { function target() external view returns (address) { return address(0); } }\n";
const DEFAULT_SCENARIO_ETH = "10";
const FILLABLE = /^(address|bool|string|bytes|bytes32|u?int(8|16|32|64|128|256)?)$/;

export const hasScenario = (source: string) => /\bcontract\s+Scenario\b/.test(source);

/** Compiles the source (with a placeholder Scenario if it has none) and lists its contracts. */
export async function inspectSource(source: string): Promise<ContractInfo[]> {
  const compiled = await compile(hasScenario(source) ? source : source + PLACEHOLDER_SCENARIO, NO_OP_EXPLOIT);
  try {
    if (!compiled.ok) throw new PrepareError(compiled.reason === "target" ? `the contract does not compile: ${compiled.message}` : compiled.message);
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
/** An input we can fill: a simple value, or another contract from the same source. */
const fillable = (input: AbiParameter) => FILLABLE.test(input.type) || contractType(input) !== undefined;

/**
 * The contract to attack when the source has no Scenario. A contract that takes other contracts in
 * its constructor (a vault taking its token) is usually the one holding value, so it wins; then the
 * one with the most state-changing functions; ties go to the contract declared last.
 */
export function pickTarget(contracts: ContractInfo[]): ContractInfo {
  const candidates = contracts
    .filter((c) => c.name !== "Scenario" && c.deployable && c.constructorInputs.every(fillable))
    .map((c, index) => ({ c, index, score: c.constructorInputs.filter((input) => contractType(input)).length * 100 + stateChanging(c.abi).length }));
  if (candidates.length === 0) throw new PrepareError("no contract in the source can be deployed on its own (abstract contracts, interfaces, or constructor arguments of complex types)");
  candidates.sort((a, b) => b.score - a.score || b.index - a.index);
  return candidates[0].c;
}

function argumentFor(input: AbiParameter, index: number, deployed: Map<string, string> = new Map()): string {
  const wanted = contractType(input);
  if (wanted) return deployed.get(wanted) ?? `${wanted}(address(this))`;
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

const callWith = (target: string, fn: AbiFunction, value?: string) => {
  const signature = `${fn.name}(${fn.inputs.map((input) => input.type).join(",")})`;
  const values = fn.inputs.map((input, i) => argumentFor({ ...input, internalType: undefined } as AbiParameter, i));
  return `${target}.call${value ? `{value: ${value}}` : ""}(abi.encodeWithSignature(${JSON.stringify(signature)}${values.map((v) => `, ${v}`).join("")}))`;
};

/**
 * A Scenario that deploys `target` and the contracts its constructor needs (the deployer is the
 * Scenario, not the attacker), does the target's usual setup, gives it some of any token the
 * Scenario can mint, and gives it the scenario's ETH as other users' funds.
 */
export function scenarioFor(target: ContractInfo, contracts: ContractInfo[] = [target]): string {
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
  order.forEach((c, i) => {
    const variable = `c${i}`;
    const args = c.constructorInputs.map((input, k) => argumentFor(input, k, deployed)).join(", ");
    const value = c === target && c.constructorPayable ? "{value: msg.value}" : "";
    lines.push(`        ${c.name} ${variable} = new ${c.name}${value}(${args});`);
    deployed.set(c.name, variable);
  });
  lines.push(`        deployed = address(${deployed.get(target.name)});`);

  // Usual setup by the deployer (initialize / init / setUp, once), so an uninitialized contract is
  // not reported as "anyone can take it"; a setup that can be called again is still found.
  for (const fn of stateChanging(target.abi).filter((f) => /^(initialize|init|setUp|setup)$/i.test(f.name) && f.inputs.every((input) => FILLABLE.test(input.type)))) {
    lines.push(`        { (bool done, ) = ${callWith("deployed", fn)}; done; }`);
  }
  // Tokens the target can hold: mint some to it from any helper token the Scenario deployed.
  for (const c of order.filter((c) => c !== target)) {
    const mint = stateChanging(c.abi).find((f) => f.name === "mint" && f.inputs.length === 2 && f.inputs[0].type === "address" && f.inputs[1].type === "uint256");
    if (mint) lines.push(`        { (bool done, ) = address(${deployed.get(c.name)}).call(abi.encodeWithSignature("mint(address,uint256)", deployed, uint256(1000 ether))); done; }`);
  }
  // ETH as other users' funds: payable constructor took it; otherwise a payable function without
  // arguments, then one with simple arguments (deposit(address) and the like), then a plain transfer.
  if (!target.constructorPayable) lines.push(...fundingLines(target.abi));
  return `

// Added by the Enclaus scan API: deploys ${target.name}${order.length > 1 ? ` (and ${order.filter((c) => c !== target).map((c) => c.name).join(", ")})` : ""}, does its usual setup and gives it the scenario's funds.
contract Scenario {
    address private deployed;

    constructor() payable {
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
function fundingLines(abi: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const payable = stateChanging(abi)
    .filter((f) => f.stateMutability === "payable" && f.inputs.every((input) => FILLABLE.test(input.type)))
    .filter((f) => {
      const signature = `${f.name}(${f.inputs.map((input) => input.type).join(",")})`;
      return seen.has(signature) ? false : (seen.add(signature), true);
    });
  payable.sort((a, b) => a.inputs.length - b.inputs.length);
  const lines = ["        if (msg.value > 0) {", "            bool ok;"];
  for (const fn of payable) lines.push(`            if (!ok) (ok, ) = ${callWith("deployed", fn, "msg.value")};`);
  lines.push('            if (!ok) (ok, ) = deployed.call{value: msg.value}("");', "        }");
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
  const renamed = source.replace(/\bcontract\s+Scenario\b/, "contract CallerScenario");
  const abi = contracts.filter((c) => c.name !== "Scenario" && c.deployable).flatMap((c) => c.abi);
  return `${renamed}

// Added by the Enclaus scan API: the caller's Scenario (now CallerScenario) has a constructor that
// does not take ETH, so this one deploys it and gives its target the scenario's funds.
contract Scenario {
    address private deployed;

    constructor() payable {
        deployed = new CallerScenario().target();
${fundingLines(abi).join("\n")}
    }

    function target() external view returns (address) {
        return deployed;
    }
}
`;
}

const addressViews = (abi: readonly unknown[]) =>
  (abi as AbiFunction[])
    .filter((fn) => fn.type === "function" && (fn.stateMutability === "view" || fn.stateMutability === "pure") && fn.inputs.length === 0 && fn.outputs.length === 1 && fn.outputs[0].type === "address")
    .map((fn) => `${fn.name}()`);

const hasBalanceOf = (abi: readonly unknown[]) =>
  (abi as AbiFunction[]).some((fn) => fn.type === "function" && fn.name === "balanceOf" && fn.inputs.length === 1 && fn.inputs[0].type === "address");

const TOKEN_GETTER = /^(token|asset|underlying|stakingToken|rewardToken|want)\(\)$/i;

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
  for (const getter of new Set(abis.flatMap(addressViews))) {
    if (TOKEN_GETTER.test(getter)) add({ template: "funds-leave", asset: { kind: "erc20", getter } });
    else add({ template: "role-taken", getter });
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
    source += scenarioFor(target, contracts);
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
      fallbackSources.push({ source: renamed + scenarioFor(target, contracts), note: `Your Scenario could not be deployed, or found nothing, so the scan deployed ${target.name} itself instead.`, ownSetup: true });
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
