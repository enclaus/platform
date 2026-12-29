import { describe, expect, it } from "vitest";
import { explainCouldNotCheck, withNextStep } from "../src/could-not-check.ts";

describe("could-not-check explanations", () => {
  it("gives a step and a next action for every kind the scan API sends", () => {
    const kinds = ["not-verified", "multi-file", "fetch-failed", "flatten-failed", "does-not-compile", "compiler-failed", "exploit-does-not-compile", "no-deployable-contract", "unknown-target", "setup-reverted", "no-callable-functions", "nothing-scanned", "timeout"];
    for (const kind of kinds) {
      for (const mode of ["address", "source"] as const) {
        const explained = explainCouldNotCheck(kind, mode);
        expect(explained, kind).not.toBeNull();
        expect(explained!.nextStep.length, kind).toBeGreaterThan(20);
        expect(explained!.nextStep, kind).not.toMatch(/—/);
      }
    }
  });

  it("tells a caller by address to paste the source, and a caller with source what to change", () => {
    expect(explainCouldNotCheck("setup-reverted", "address")!.nextStep).toMatch(/Pre-check/);
    expect(explainCouldNotCheck("setup-reverted", "source")!.nextStep).not.toMatch(/Pre-check/);
  });

  it("leaves other bodies alone, including inherited object keys", () => {
    expect(withNextStep({ error: "busy" }, "address")).toEqual({ error: "busy" });
    expect(withNextStep({ error: "x", kind: "toString" }, "address")).toEqual({ error: "x", kind: "toString" });
    expect(withNextStep({ error: "x", kind: "timeout" }, "source")).toMatchObject({ step: "search" });
  });
});
