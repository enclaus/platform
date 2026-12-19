// Verifies the Enclaus arbiter's enclave attestation yourself, with the same checks the app runs:
// Intel's DCAP signature (collateral from Phala's PCCS), both keys bound in the report data, the
// event log replayed to RTMR3, and the compose hash. $0, no wallet.
//   node scripts/verify-arbiter.ts <arbiter url or saved attestation.json> [published compose hash ...]
// Without published hashes it prints the measured compose hash for you to compare with the one in
// the public repo's arbiter/enclave/docker-compose.yml (Phala builds the app-compose from that file).
import { readFileSync } from "node:fs";
import { getCollateralAndVerify } from "@phala/dcap-qvl";
import { type ArbiterAttestationDoc, verifyArbiterAttestation } from "@enclaus/core";

const [source, ...published] = process.argv.slice(2);
if (!source) throw new Error("usage: node scripts/verify-arbiter.ts <arbiter url | attestation.json> [compose hash ...]");
const doc: ArbiterAttestationDoc = source.startsWith("http")
  ? await (await fetch(`${source.replace(/\/$/, "")}/attestation`)).json()
  : JSON.parse(readFileSync(source, "utf8"));

const result = await verifyArbiterAttestation(doc, {
  publishedComposeHashes: published.length ? published : [doc.composeHash ?? ""],
  verifyQuote: async (quote) => {
    const verified = await getCollateralAndVerify(quote);
    const td = verified.report.asTd10() ?? verified.report.asTd15()?.base ?? verified.report.asTd15Ex()?.base.base;
    if (!td) throw new Error("not a TDX quote");
    return { status: String(verified.status), reportData: td.reportData, rtMr3: td.rtMr3 };
  },
});
console.log("VERIFIED");
console.log(`  Intel TCB status  ${result.tcbStatus}`);
console.log(`  compose hash      ${result.composeHash}${published.length ? " (published)" : " (compare it with the published one)"}`);
console.log(`  signer            ${result.signer}`);
console.log(`  sealing key       ${result.sealingPublicKey}`);
