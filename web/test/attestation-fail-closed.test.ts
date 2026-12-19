// The app's attestation check fails closed (security triage 2026-12-18): no SIMULATED arbiter outside
// local development, and a stored attestation is reused only while it is recent, TDX-verified and for
// a build that is still published.
import { describe, expect, it } from "vitest";
import { ATTESTATION_REUSE_SECONDS, type Attestation, reusableAttestation, simulatedArbiterAllowed } from "../lib/enclave";

const NOW = 1_800_000_000;
const stored = (over: Partial<Attestation> = {}) => ({ mode: "TDX", composeHash: "0xAbC123", verifiedAt: NOW - 60, ...over }) as unknown as Attestation;

describe("reusableAttestation", () => {
  it("reuses a recent TDX-verified attestation of a published build", () => {
    expect(reusableAttestation(stored(), ["deadbeef", " abc123 "], NOW)).not.toBeNull();
  });

  it("refuses a build that is no longer published", () => {
    expect(reusableAttestation(stored(), ["deadbeef"], NOW)).toBeNull();
    expect(reusableAttestation(stored(), [""], NOW)).toBeNull();
  });

  it("refuses an old, unverified or non-TDX copy", () => {
    expect(reusableAttestation(stored({ verifiedAt: NOW - ATTESTATION_REUSE_SECONDS - 1 }), ["abc123"], NOW)).toBeNull();
    expect(reusableAttestation(stored({ verifiedAt: undefined }), ["abc123"], NOW)).toBeNull();
    expect(reusableAttestation(stored({ mode: "SIMULATED" } as never), ["abc123"], NOW)).toBeNull();
    expect(reusableAttestation(null, ["abc123"], NOW)).toBeNull();
  });
});

describe("simulatedArbiterAllowed", () => {
  it("allows a SIMULATED arbiter only on a loopback ARBITER_URL", () => {
    expect(simulatedArbiterAllowed({ ARBITER_URL: "http://127.0.0.1:8080" })).toBe(true);
    expect(simulatedArbiterAllowed({ ARBITER_URL: "http://localhost:8080" })).toBe(true);
    expect(simulatedArbiterAllowed({ ARBITER_URL: "https://73d9-8080.dstack-pha1-prod9.phala.network" })).toBe(false);
    expect(simulatedArbiterAllowed({ ARBITER_URL: "http://127.0.0.1.evil.example" })).toBe(false);
    expect(simulatedArbiterAllowed({})).toBe(false);
  });
});
