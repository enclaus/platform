// GET /api/topup/status?depositAddress=0x…   signed-in wallet: where its top-up is (lib/topup.ts).
import { NextResponse } from "next/server";
import { ApiError, requireWallet, route } from "@/lib/api";
import { TopupError, topupEnabled, topupStatus } from "@/lib/topup";

export const GET = route(async (request: Request) => {
  if (!topupEnabled()) throw new ApiError(404, "not found");
  const wallet = await requireWallet();
  try {
    return NextResponse.json(await topupStatus(wallet, new URL(request.url).searchParams.get("depositAddress") ?? ""));
  } catch (error) {
    if (error instanceof TopupError) throw new ApiError(error.status, error.message);
    throw error;
  }
});
