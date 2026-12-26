// The attack surface: every state-changing function in the target's source, whatever contract it
// is declared in. The deployed target may be any of them (or forward calls to another, as a proxy
// does), so all are tried against the target address with low-level calls.

import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { type AbiFunction, toFunctionSelector } from "viem";
import { compile, removeWorkdir } from "@enclaus/runner";

export interface TargetFunction {
  name: string;
  /** Canonical signature, e.g. "transfer(address,uint256)". */
  signature: string;
  selector: string;
  inputs: string[];
  payable: boolean;
  /** Declared in this contract (for reports only). */
  contract: string;
}

// Fixed-size bytesN (1-32) and every integer width (8-256 in steps of 8) are filled too: real 0.8 code
// takes bytes8 keys, bytes4 selectors, uint96 or uint24 amounts.
const INT_WIDTH = "(8|16|24|32|40|48|56|64|72|80|88|96|104|112|120|128|136|144|152|160|168|176|184|192|200|208|216|224|232|240|248|256)";
const SUPPORTED_INPUT = new RegExp("^(address|bool|bytes|string|bytes([1-9]|[12][0-9]|3[0-2])|u?int" + INT_WIDTH + "?)$");
const NO_OP_EXPLOIT = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract Exploit { function run(address) external {} }\n";

/** Functions whose inputs Kestrel v0 can fill. Others (arrays, structs, tuples) are skipped. */
export function functionsFromAbi(abi: readonly unknown[], contract: string): TargetFunction[] {
  return (abi as AbiFunction[])
    .filter((item) => item.type === "function" && (item.stateMutability === "nonpayable" || item.stateMutability === "payable"))
    .filter((item) => item.inputs.every((input) => SUPPORTED_INPUT.test(input.type)))
    .map((item) => {
      const signature = `${item.name}(${item.inputs.map((input) => input.type).join(",")})`;
      return { name: item.name, signature, selector: toFunctionSelector(signature), inputs: item.inputs.map((input) => input.type), payable: item.stateMutability === "payable", contract };
    });
}

/** Compiles the target source and lists its functions, without duplicates. Scenario is the harness, not a target. */
export async function attackSurface(source: string): Promise<TargetFunction[]> {
  const compiled = await compile(source, NO_OP_EXPLOIT, undefined, { viaIrRetry: true });
  try {
    if (!compiled.ok) throw new Error(`target does not compile: ${compiled.message}`);
    const outDir = path.join(compiled.workdir, "out", "Target.sol");
    const seen = new Set<string>();
    const functions: TargetFunction[] = [];
    for (const file of await readdir(outDir)) {
      const contract = file.replace(/\.json$/, "");
      if (contract === "Scenario") continue;
      const json = JSON.parse(await readFile(path.join(outDir, file), "utf8"));
      for (const fn of functionsFromAbi(json.abi, contract)) {
        if (seen.has(fn.selector)) continue;
        seen.add(fn.selector);
        functions.push(fn);
      }
    }
    return functions;
  } finally {
    await removeWorkdir(compiled.workdir);
  }
}
