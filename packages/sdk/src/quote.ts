// Intel DCAP verification of a TDX quote, with collateral from Phala's PCCS (Intel's root of trust).
import { getCollateralAndVerify } from "@phala/dcap-qvl";
import { AttestationError, type QuoteCheck } from "@enclaus/core";

export async function verifyQuoteWithIntel(quote: Uint8Array): Promise<QuoteCheck> {
  const verified = await getCollateralAndVerify(quote);
  const td = verified.report.asTd10() ?? verified.report.asTd15()?.base ?? verified.report.asTd15Ex()?.base.base;
  if (!td) throw new AttestationError("the quote is not a TDX quote");
  return { status: String(verified.status), reportData: td.reportData, rtMr3: td.rtMr3 };
}
