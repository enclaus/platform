// Repairs Solidity source that an agent's tooling mangled on the way here. Seen in OffRouter
// Studio's evaluation on 2026-12-02: the source arrived with every line break removed, so the first
// `//` comment swallowed the rest of the file and nothing compiled. Each repair returns a candidate;
// prepareScan compiles them in order and keeps the first that compiles. Pure string work.

/** Markdown fences around the code (```solidity ... ```), which some models send as part of the source. */
export function stripFences(source: string): string {
  const fenced = source.match(/^\s*```[a-zA-Z]*\s*\n?([\s\S]*?)\n?```\s*$/);
  return fenced ? fenced[1] : source;
}

/** Literal "\n" sequences instead of line breaks (the JSON string was escaped twice). */
export function unescapeLiteralNewlines(source: string): string | null {
  const real = (source.match(/\n/g) ?? []).length;
  const literal = (source.match(/\\n/g) ?? []).length;
  if (literal < 2 || real > literal) return null;
  return source.replace(/\\r\\n|\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"');
}

// Where a `//` comment most likely ended when the line breaks were lost: the next Solidity
// declaration, recognised by its shape (`contract Name {`, `function name(`), not by the bare word,
// because comments say things like "a contract can re-enter". No leading \b: with the line breaks
// removed, the next line is glued to the comment ("...withdraw().contract Vault {").
// STRONG is tried first; WIDE also ends a comment at a likely statement.
const NAME = "[A-Za-z_]\\w*";
const STRONG = new RegExp(
  [
    "pragma\\s+solidity",
    'import\\s*["{*]',
    `(abstract\\s+)?contract\\s+${NAME}\\s*(is\\b|\\{)`,
    `interface\\s+${NAME}\\s*(is\\b|\\{)`,
    `library\\s+${NAME}\\s*\\{`,
    `function\\s+${NAME}\\s*\\(`,
    "constructor\\s*\\(",
    `modifier\\s+${NAME}\\s*[({]`,
    `event\\s+${NAME}\\s*\\(`,
    `error\\s+${NAME}\\s*\\(`,
    `struct\\s+${NAME}\\s*\\{`,
    `enum\\s+${NAME}\\s*\\{`,
    "mapping\\s*\\(",
    "receive\\s*\\(\\s*\\)",
    "fallback\\s*\\(",
    `using\\s+${NAME}\\s+for\\b`,
    "[{}]",
  ].join("|"),
);
const WIDE = new RegExp(
  [
    STRONG.source,
    `\\b(uint\\d*|int\\d*|address|bool|bytes\\d*|string)(\\s+(public|private|internal|immutable|constant|payable))*\\s+${NAME}\\s*[=;]`,
    "\\brequire\\s*\\(",
    "\\bif\\s*\\(",
    "\\bfor\\s*\\(",
    "\\bwhile\\s*\\(",
    "\\breturn\\b",
    `\\bemit\\s+${NAME}\\s*\\(`,
    "\\brevert\\b",
    "\\bunchecked\\s*\\{",
    ";",
  ].join("|"),
);
// A lost line break usually leaves the next line's indentation behind: two or more spaces (or a
// tab) inside a comment mark where the next line started (top-level lines are caught by STRONG).
const INDENT = new RegExp(`[ \\t]{2,}(?=\\S)|${STRONG.source}`);

// The license id ends where the next token starts, even when glued to it ("MITpragma").
const SPDX = /^\/\/\s*SPDX-License-Identifier:\s*[A-Za-z0-9.+-]+?(?=pragma|import|contract|abstract|interface|library|\/\/|\/\*|\s|$)/;

/** Puts line breaks back after `//` comments in source that arrived on (almost) one line. */
export function restoreCommentBreaks(source: string, boundary: "indent" | "strong" | "wide"): string | null {
  if ((source.match(/\n/g) ?? []).length > 2 || !source.includes("//")) return null;
  const ends = boundary === "indent" ? INDENT : boundary === "strong" ? STRONG : WIDE;
  let out = "";
  let i = 0;
  let inString: string | null = null;
  while (i < source.length) {
    const ch = source[i];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += source[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (ch === inString) inString = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2);
      const stop = close < 0 ? source.length : close + 2;
      out += source.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const rest = source.slice(i);
      const spdx = rest.match(SPDX);
      let length: number;
      if (spdx) {
        length = spdx[0].length;
      } else {
        // Skip the slashes so the boundary search starts inside the comment's text.
        const text = rest.slice(2).replace(/^\/+/, "");
        const offset = rest.length - text.length;
        const hit = text.search(ends);
        length = hit < 0 ? rest.length : offset + hit;
      }
      out += `${rest.slice(0, length).trimEnd()}\n`;
      i += length;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Candidates to compile, in order: the source as sent (fences removed), then each repair that applies. */
export function sourceCandidates(sent: string): { source: string; note: string | null }[] {
  const base = stripFences(sent);
  const list: { source: string; note: string | null }[] = [{ source: base, note: base === sent ? null : "Your source was wrapped in Markdown code fences; the scan removed them." }];
  const unescaped = unescapeLiteralNewlines(base);
  if (unescaped) list.push({ source: unescaped, note: 'Your source had literal "\\n" sequences instead of line breaks; the scan turned them back into line breaks.' });
  for (const boundary of ["indent", "strong", "wide"] as const) {
    const restored = restoreCommentBreaks(base, boundary);
    if (restored && restored !== base) list.push({ source: restored, note: "Your source arrived on one line (its line breaks were lost on the way), so the scan put line breaks back after its comments." });
  }
  return list;
}
