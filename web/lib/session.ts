// Reads the signed-in wallet from the session cookie, for server components and API routes.
import { cookies } from "next/headers";
import type { Address } from "viem";
import { SESSION_COOKIE, readToken } from "./auth";
import { serverEnv } from "./env";

export async function currentWallet(): Promise<Address | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const data = await readToken("session", token, serverEnv("SESSION_SECRET"), Math.floor(Date.now() / 1000));
  return typeof data?.addr === "string" ? (data.addr as Address) : null;
}
