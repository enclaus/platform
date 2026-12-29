// How much Solidity code a source holds, comments left out. The scan limits code, not comments:
// a flattened file (MiraiFi, 2026-12-28) is mostly license headers and NatSpec, and was refused at
// 100,000 characters before it ever reached the payment step. Pure and dependency-free (runs in the
// browser too).
//
// A small scanner, not a regex: "//" and "/*" inside string literals ("https://x", '/* not a comment */')
// are code, and a comment ends only where Solidity ends it. Handles "..." and '...' with backslash
// escapes, including unicode"..." and hex"..." (same quotes). An unterminated block comment or string runs to
// the end of the source; the compiler will refuse it anyway.

/** The source with every comment removed (line comments up to, not including, the newline). */
export function stripSolidityComments(source: string): string {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const c = source[i];
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n" && source[i] !== "\r") i++;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      // Keep a space so tokens on both sides of an inline comment stay apart.
      out += " ";
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      const start = i;
      i++;
      while (i < n && source[i] !== c && source[i] !== "\n") i += source[i] === "\\" ? 2 : 1;
      i = Math.min(n, i + 1);
      out += source.slice(start, i);
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** Characters of code, comments not counted (what the scan's size limit measures). */
export function solidityCodeLength(source: string): number {
  return stripSolidityComments(source).length;
}
