import { describe, expect, it } from "vitest";
import { solidityCodeLength, stripSolidityComments } from "../src/source-size.ts";

describe("stripSolidityComments", () => {
  it("removes line, block and NatSpec comments", () => {
    const source = "/// @notice hi\ncontract A { // trailing\n  /* block\n spans */ uint x; /** natspec */ }\n";
    expect(stripSolidityComments(source)).toBe("\ncontract A { \n    uint x;   }\n");
  });

  it("keeps // and /* inside string literals, with escapes and both quote kinds", () => {
    const source = `contract A { string u = "https://x.y/*z*/"; string v = 'it\\'s // fine'; string w = "a\\"//b"; }`;
    expect(stripSolidityComments(source)).toBe(source);
    expect(stripSolidityComments(`string h = hex"2f2f"; // gone`)).toBe(`string h = hex"2f2f"; `);
  });

  it("keeps pragma and code; the SPDX line is a comment and is not counted", () => {
    const source = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\ncontract A {}\n";
    expect(stripSolidityComments(source)).toBe("\npragma solidity 0.8.24;\ncontract A {}\n");
  });

  it("keeps tokens apart across an inline block comment, and survives unterminated ones", () => {
    expect(stripSolidityComments("uint/*x*/y;")).toBe("uint y;");
    expect(stripSolidityComments("contract A {} /* never closed")).toBe("contract A {}  ");
    expect(stripSolidityComments('string s = "never closed')).toBe('string s = "never closed');
    expect(stripSolidityComments("a / b * c")).toBe("a / b * c");
  });

  it("counts code only", () => {
    const comments = "// " + "x".repeat(150_000) + "\n";
    expect(solidityCodeLength(comments + "contract A {}")).toBe("\ncontract A {}".length);
  });
});
