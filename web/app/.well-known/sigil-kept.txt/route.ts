// Proof for Sigil Kept (sigilvault.fun/kept) that enclaus.dev runs the ENCLAUS token's site.
// Public token only; the claim key that adds promises stays offline in .sigil-kept-claim-key.
const TOKEN = "sigil-kept-6785f469b7ea2ede6dffddee562b98ca05057b51";

export const dynamic = "force-static";

export function GET() {
  return new Response(`${TOKEN}\n`, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=300" } });
}
