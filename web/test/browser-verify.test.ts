// Checking the arbiter's attestation in the browser: the published list is read from the public repo's table, and the
// verdict keeps "the attestation does not hold" (failed) apart from "something could not be fetched" (unavailable).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type ArbiterAttestationDoc, type QuoteCheck, reportDataOf } from "@enclaus/core";
import { BrowserVerifyUnavailable, parsePublishedHashes, verifyInBrowser } from "../lib/browser-verify.ts";

const SIGNER = "0x1ae6224CFF15994Ed0df927C52e022Ee070Ac254";
const KEY = "ab".repeat(32);
const APP_COMPOSE = JSON.stringify({ name: "enclaus-arbiter", docker_compose_file: "services: {}" });
const COMPOSE_HASH = createHash("sha256").update(APP_COMPOSE).digest("hex");

const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!.map((pair) => parseInt(pair, 16)));
const hex = (data: Uint8Array) => Array.from(data, (b) => b.toString(16).padStart(2, "0")).join("");

// A one-entry event log whose replay is sha384(zeros(48) || digest), as the real check does.
const composeEvent = { imr: 3, event_type: 1, digest: "cd".repeat(48), event: "compose-hash", event_payload: COMPOSE_HASH };
const rtMr3 = new Uint8Array(createHash("sha384").update(Buffer.concat([Buffer.alloc(48), Buffer.from(composeEvent.digest, "hex")])).digest());

const doc = (over: Partial<ArbiterAttestationDoc> = {}): ArbiterAttestationDoc => ({
  mode: "TDX",
  sealingPublicKey: KEY,
  sealingPublicKeyV2: null,
  signer: SIGNER,
  quote: "00".repeat(8),
  eventLog: JSON.stringify([composeEvent]),
  appCompose: APP_COMPOSE,
  composeHash: COMPOSE_HASH,
  ...over,
});

const goodQuote = (over: Partial<QuoteCheck> = {}): QuoteCheck => ({ status: "UpToDate", reportData: bytes(reportDataOf(KEY, SIGNER).slice(2)), rtMr3, ...over });
const table = (rows: string[]) => `# Published\n\n| Date | Compose hash | Image |\n|---|---|---|\n${rows.join("\n")}\n`;
const published = table([`| 2026-12-04 | \`${COMPOSE_HASH}\` | ghcr.io/x |`, `| 2026-12-03 (retired) | \`${"11".repeat(32)}\` | ghcr.io/y |`]);

describe("parsePublishedHashes", () => {
  it("takes current builds only, lowercased, and skips retired rows, the header and prose", () => {
    const text = table([`| 2026-12-04 | \`${COMPOSE_HASH.toUpperCase()}\` | img |`, `| 2026-12-03 (retired) | \`${"11".repeat(32)}\` | img |`, "| 2026-12-02 | `not-a-hash` | img |"]) + "\nLimits: a `" + "22".repeat(32) + "` in prose is not a row.\n";
    expect(parsePublishedHashes(text)).toEqual([COMPOSE_HASH]);
  });

  it("returns nothing for text without a table", () => {
    expect(parsePublishedHashes("")).toEqual([]);
  });
});

describe("verifyInBrowser", () => {
  const deps = (over: Partial<Parameters<typeof verifyInBrowser>[1]> = {}) => ({
    fetchPublished: async () => published,
    verifyQuote: async () => goodQuote(),
    ...over,
  });

  it("verifies a good attestation and reports the keys it proved", async () => {
    const verdict = await verifyInBrowser(doc(), deps(), 1_800_000_000_000);
    expect(verdict.state).toBe("verified");
    if (verdict.state === "verified") {
      expect(verdict.result.composeHash).toBe(COMPOSE_HASH);
      expect(verdict.result.sealingPublicKey).toBe(KEY);
      expect(verdict.builds).toBe(1);
      expect(verdict.checkedAt).toBe(1_800_000_000);
    }
    expect(hex(bytes("0a0b"))).toBe("0a0b");
  });

  it("says failed when the quote does not bind the keys the app offers", async () => {
    const verdict = await verifyInBrowser(doc({ sealingPublicKey: "cd".repeat(32) }), deps());
    expect(verdict).toMatchObject({ state: "failed", why: expect.stringMatching(/does not bind these keys/) });
  });

  it("says failed when the build is not on the published list", async () => {
    const verdict = await verifyInBrowser(doc(), deps({ fetchPublished: async () => table([`| 2026-12-04 | \`${"33".repeat(32)}\` | img |`]) }));
    expect(verdict).toMatchObject({ state: "failed", why: expect.stringMatching(/not a published Enclaus arbiter build/) });
  });

  it("says failed when the event log does not replay to the quote", async () => {
    const verdict = await verifyInBrowser(doc(), deps({ verifyQuote: async () => goodQuote({ rtMr3: new Uint8Array(48) }) }));
    expect(verdict).toMatchObject({ state: "failed", why: expect.stringMatching(/RTMR3/) });
  });

  it("says failed for a bad Intel TCB status and when the quote verifier rejects the quote", async () => {
    expect((await verifyInBrowser(doc(), deps({ verifyQuote: async () => goodQuote({ status: "Revoked" }) }))).state).toBe("failed");
    const rejected = await verifyInBrowser(doc(), deps({ verifyQuote: async () => { throw new Error("signature mismatch"); } }));
    expect(rejected).toMatchObject({ state: "failed", why: expect.stringMatching(/Intel's quote check failed: signature mismatch/) });
  });

  it("says failed for an arbiter that is not in an enclave", async () => {
    expect((await verifyInBrowser(doc({ mode: "SIMULATED" }), deps())).state).toBe("failed");
  });

  it("says unavailable, not failed, when GitHub or the collateral cannot be fetched", async () => {
    const noGithub = await verifyInBrowser(doc(), deps({ fetchPublished: async () => { throw new Error("offline"); } }));
    expect(noGithub).toMatchObject({ state: "unavailable", why: expect.stringMatching(/GitHub/) });
    const noPccs = await verifyInBrowser(doc(), deps({ verifyQuote: async () => { throw new BrowserVerifyUnavailable("Intel's collateral could not be fetched from our enclave host's service."); } }));
    expect(noPccs).toMatchObject({ state: "unavailable", why: expect.stringMatching(/enclave host/) });
    expect((await verifyInBrowser(doc(), deps({ fetchPublished: async () => "no table here" }))).state).toBe("unavailable");
  });
});
