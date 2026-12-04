// The Enclaus token's contract address, from ONE setting: the TOKEN_ADDRESS secret (also read by
// lib/access.ts for holder access). Unset or invalid means "not launched": the landing page shows no
// token block and the docs keep their "posted at launch" text. Never hardcode an address here.
import { type Address, getAddress, isAddress } from "viem";
import { optionalEnv } from "./env";

/** Where to get the token: the TOKEN_BUY_URL setting, https only. Null while unset or invalid, so no link is shown.
 *  Never hardcode a venue here: the user chooses it and can change it without a deploy. */
export function tokenBuyUrl(): string | null {
  const value = optionalEnv("TOKEN_BUY_URL");
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export const EXPLORER_TOKEN_URL = "https://robinhoodchain.blockscout.com/token/";

/** The token address (checksummed), or null while the token does not exist. */
export function tokenAddress(): Address | null {
  const value = optionalEnv("TOKEN_ADDRESS");
  return value && isAddress(value) ? getAddress(value) : null;
}

// Markers in the generated page HTML where the token block goes. The landing marker comes from
// prototype/index.html; the docs pair wraps the "posted at launch" text in prototype/tools/docs/token.md.
export const LANDING_SLOT = '<div data-token-ca hidden></div>';
const DOCS_SLOT = /<!-- token-ca -->[\s\S]*?<!-- \/token-ca -->/;

/** The block as HTML. Safe to inline: `address` is a checksummed hex address, nothing else. */
export function tokenBlockHtml(address: Address): string {
  const explorer = `${EXPLORER_TOKEN_URL}${address}`;
  return `<div class="token-ca">
  <span class="eyebrow">Contract address · Robinhood Chain</span>
  <div class="token-ca__row">
    <code class="token-ca__address">${address}</code>
    <div class="token-ca__actions">
      <button class="token-ca__button" type="button" data-copy-text="${address}" aria-label="Copy the contract address"><svg class="icon icon--16" aria-hidden="true"><use href="/assets/icons.svg#copy"/></svg><span>Copy</span></button>
      <a class="token-ca__button" href="${explorer}" target="_blank" rel="noopener noreferrer">Blockscout<svg class="icon icon--16" aria-hidden="true"><use href="/assets/icons.svg#arrow-right"/></svg></a>
    </div>
  </div>
  <p class="token-ca__warning"><svg class="icon icon--16" aria-hidden="true"><use href="/assets/icons.svg#lock"/></svg><span>Only this address is ours. Any other token using the Enclaus name is not from us. Check the address before you trade or approve anything.</span></p>
</div>`;
}

/** Landing page: a short section with the block, or nothing at all before launch. */
export function withLandingToken(html: string): string {
  const address = tokenAddress();
  const section = address
    ? `<section class="section token-section" id="token" aria-labelledby="token-title">
  <div class="section__head">
    <span class="chip"><svg class="icon" aria-hidden="true"><use href="/assets/icons.svg#coin"/></svg>Token</span>
    <h2 id="token-title" class="token-section__title">The Enclaus token</h2>
    <p>Holders get free Kestrel scans, see new tasks first and vote on what Kestrel learns next. <a href="/docs/token">What it does and does not do</a>.</p>
  </div>
  ${tokenBlockHtml(address)}
</section>`
    : "";
  return html.replace(LANDING_SLOT, section);
}

/** Docs token page: swaps the "posted at launch" text for the block once the address is set. */
export function withDocsToken(html: string): string {
  const address = tokenAddress();
  return address ? html.replace(DOCS_SLOT, tokenBlockHtml(address)) : html;
}
