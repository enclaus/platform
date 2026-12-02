"use client";
// Recovers a verdict's signer in the visitor's browser (EIP-712, "Enclaus Arbiter" v1), so the proof
// page's claim does not rest on our server. Shown on /proof/<id>.
import { useState } from "react";
import { type Hex, recoverTypedDataAddress } from "viem";
import { type Verdict, verdictFromJson, verdictTypedData } from "@enclaus/core";
import { Icon } from "./Icon";

type VerdictJson = Omit<Verdict, "issuedAt"> & { issuedAt: string };

export function VerifyVerdict({ verdict, signature, expected }: { verdict: VerdictJson; signature: Hex; expected: string }) {
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  async function verify() {
    try {
      const signer = await recoverTypedDataAddress({ ...verdictTypedData(verdictFromJson(verdict)), signature });
      const ok = signer.toLowerCase() === expected.toLowerCase();
      setResult({ ok, text: ok ? `Signer is ${signer}, the published enclave key` : `Signer is ${signer}, not the published enclave key` });
    } catch (error) {
      setResult({ ok: false, text: `Could not check the signature: ${(error as Error).message}` });
    }
  }

  if (!result) {
    return <button className="button button--blue button--small" type="button" onClick={verify}>Verify signature</button>;
  }
  return (
    <span className={`proof-verify__result${result.ok ? "" : " is-bad"}`} role="status">
      <Icon name={result.ok ? "check" : "x"} />
      {result.text}
    </span>
  );
}
