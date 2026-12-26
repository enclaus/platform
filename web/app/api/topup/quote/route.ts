// POST /api/topup/quote { from: "base" | "arbitrum", amountUsdg }   signed-in wallet: a NEAR Intents quote that
// swaps USDC on that chain into exactly amountUsdg USDG in the same wallet on Robinhood Chain (lib/topup.ts).
import { NextResponse } from "next/server";
import { ApiError, readJson, requireWallet, route } from "@/lib/api";
import { TOPUP_ORIGINS, TopupError, topupEnabled, topupQuote } from "@/lib/topup";

export const POST = route(async (request: Request) => {
  if (!topupEnabled()) throw new ApiError(404, "not found");
  const wallet = await requireWallet();
  const body = await readJson<{ from?: string; amountUsdg?: unknown }>(request, 2_000);
  if (!body.from || !(body.from in TOPUP_ORIGINS)) throw new ApiError(400, "from must be base or arbitrum");
  try {
    return NextResponse.json(await topupQuote(wallet, body.from as keyof typeof TOPUP_ORIGINS, Number(body.amountUsdg)));
  } catch (error) {
    if (error instanceof TopupError) throw new ApiError(error.status, error.message);
    throw error;
  }
});
