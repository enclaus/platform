// The shared result page reads only what the scan API stored; a hit never carries a share id.
import { describe, expect, it } from "vitest";
import { parseAddressScan, parseSharedResult, sharePath } from "../lib/kestrel-scan";

const ID = "AbCdEfGhIjKlMnOpQrStUv";
const ADDRESS = "0x1111111111111111111111111111111111111111";

describe("share id on a scan answer", () => {
  it("keeps a valid id on none found and could not check, never on a hit or a malformed id", () => {
    const none = parseAddressScan(200, { found: false, tried: 12, durationMs: 10, summary: "none", shareId: ID });
    expect(none.shareId).toBe(ID);
    const hit = parseAddressScan(200, { found: true, tried: 2, durationMs: 10, summary: "hit", shareId: ID });
    expect(hit.shareId).toBeUndefined();
    const notVerified = parseAddressScan(422, { error: "not verified", kind: "not-verified", step: "lookup", shareId: ID });
    expect(notVerified.shareId).toBe(ID);
    expect(parseAddressScan(422, { error: "x", shareId: "../../etc/passwd" }).shareId).toBeUndefined();
    expect(sharePath(ID)).toBe(`/app/scan/${ID}`);
  });
});

describe("parseSharedResult", () => {
  const base = { id: ID, scannedAt: "2026-12-24T16:00:00.000Z", address: ADDRESS, contractName: "Coin", compiler: "0.8.24" };

  it("reads a none-found result", () => {
    expect(parseSharedResult({ ...base, outcome: "none-found", tried: 40, conditionsChecked: [{}, {}], summary: "No working exploit found." })).toMatchObject({ outcome: "none-found", tried: 40, conditionsCount: 2, contractName: "Coin" });
  });

  it("reads a could-not-check result with its step and advice", () => {
    expect(parseSharedResult({ ...base, outcome: "could-not-check", message: "not verified", kind: "not-verified", step: "lookup", nextStep: "paste the source" })).toMatchObject({ outcome: "could-not-check", step: "lookup", nextStep: "paste the source" });
  });

  it("refuses anything else: another outcome, a bad id or address, a none-found with no tries", () => {
    expect(parseSharedResult({ ...base, outcome: "hit", tried: 2 })).toBeNull();
    expect(parseSharedResult({ ...base, id: "short", outcome: "none-found", tried: 3 })).toBeNull();
    expect(parseSharedResult({ ...base, address: "0x12", outcome: "none-found", tried: 3 })).toBeNull();
    expect(parseSharedResult({ ...base, outcome: "none-found", tried: 0 })).toBeNull();
    expect(parseSharedResult(null)).toBeNull();
  });
});
