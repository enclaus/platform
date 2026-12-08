// Rules for what the model writes, checked before anything is compiled.
// The runner stays the judge of whether an exploit works; these rules keep the model from changing
// what is being judged (the target, the setup) and keep its output to the same shape a human worker
// sends. Text checks are cheap and not proof: a hit that needed a model-written Scenario is always
// reported as its own outcome ("check the setup"), never as a plain hit.

export type CheckResult = { ok: true } | { ok: false; why: string };

export const MAX_WRITTEN_BYTES = 20_000;

const declarations = (source: string) => [...source.matchAll(/\b(abstract\s+contract|contract|interface|library)\s+(\w+)/g)].map((m) => ({ kind: m[1], name: m[2] }));
const withoutComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

/** The Exploit the runner expects: one `contract Exploit` with `run(address)`, OpenZeppelin imports only. */
export function checkExploit(source: string): CheckResult {
  if (Buffer.byteLength(source) > MAX_WRITTEN_BYTES) return { ok: false, why: `the Exploit is over ${MAX_WRITTEN_BYTES} bytes` };
  const code = withoutComments(source);
  const exploits = declarations(code).filter((d) => d.name === "Exploit");
  if (exploits.length !== 1 || exploits[0].kind !== "contract") return { ok: false, why: "write exactly one `contract Exploit`" };
  if (declarations(code).some((d) => d.name === "Scenario")) return { ok: false, why: "the Exploit block must not declare a Scenario" };
  if (!/function\s+run\s*\(\s*address\b/.test(code)) return { ok: false, why: "the Exploit needs `function run(address target) external`" };
  for (const m of code.matchAll(/\bimport\s+(?:[^"';]*from\s+)?["']([^"']+)["']/g)) {
    if (!m[1].startsWith("@openzeppelin/contracts/")) return { ok: false, why: `import "${m[1]}" is not allowed (OpenZeppelin only)` };
  }
  return { ok: true };
}

/**
 * What a model-written Scenario may not contain. Each one is a way to give the attacker a role or
 * funds instead of finding a bug: a literal address (the attacker account and the next Exploit
 * address are predictable on a fresh chain), computed addresses, tx.origin, inline assembly,
 * delegatecall, selfdestruct, salted deployments.
 */
const SCENARIO_FORBIDDEN: [RegExp, string][] = [
  [/0x[0-9a-fA-F]{40}\b/, "a literal address"],
  [/\buint160\s*\(/, "an address computed from a number"],
  [/\btx\.origin\b/, "tx.origin"],
  [/\bassembly\b/, "inline assembly"],
  [/\bdelegatecall\b/, "delegatecall"],
  [/\bselfdestruct\b/, "selfdestruct"],
  [/\bsalt\s*:/, "a salted (CREATE2) deployment"],
  [/\becrecover\b/, "ecrecover"],
  [/\bimport\b/, "an import"],
];

/** A Scenario the model wrote because the automatic setup could not deploy the target. */
export function checkScenario(source: string): CheckResult {
  if (Buffer.byteLength(source) > MAX_WRITTEN_BYTES) return { ok: false, why: `the Scenario is over ${MAX_WRITTEN_BYTES} bytes` };
  const code = withoutComments(source);
  const declared = declarations(code);
  if (declared.length !== 1 || declared[0].name !== "Scenario" || declared[0].kind !== "contract") {
    return { ok: false, why: "the Scenario block must declare exactly one contract, named Scenario, and nothing else (the target's own contracts are already there)" };
  }
  if (!/function\s+target\s*\(\s*\)/.test(code)) return { ok: false, why: "the Scenario needs `function target() external view returns (address)`" };
  for (const [pattern, what] of SCENARIO_FORBIDDEN) {
    if (pattern.test(code)) return { ok: false, why: `the Scenario may not use ${what}` };
  }
  return { ok: true };
}

/** The caller's or the automatic Scenario, kept but renamed so a model-written one can take its place. */
export const setAsideScenario = (source: string) => source.replace(/\bcontract\s+Scenario\b/g, "contract CallerScenario");

/** The target source exactly as it was, then the model's Scenario. The target part is never edited. */
export function withScenario(base: string, scenario: string): string {
  return `${base}\n\n// Scenario written by Kestrel's AI step. A hit with this setup is reported as "found with an AI-written setup".\n${scenario.trim()}\n`;
}
