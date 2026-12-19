// Server-side HTML for the approved ecosystem cards, filled into the prototype's markup at
// <!--eco-list--> (content/site-pages.ts). Every text from a request goes through escapeHtml, and
// links are rebuilt from validated parts, so submitted text can never become markup.
import { type EcosystemEntry, USES, VERIFIED } from "./ecosystem";

const USE_ICONS: Record<keyof typeof USES, string> = {
  mcp: "d-robot",
  sdk: "d-code",
  x402: "coin",
  address: "d-target",
  "partner-key": "d-key",
  tasks: "lock",
};

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] as string);
}

const icon = (id: string) => `<svg class="icon" aria-hidden="true"><use href="/assets/icons.svg#${id}"/></svg>`;
const CATEGORY_LABEL = { agent: "Agent", app: "App", tool: "Tool", protocol: "Protocol" } as const;
const OUT = 'target="_blank" rel="noopener noreferrer nofollow ugc"';

/** Website shown as its host name; only https URLs are stored (lib/ecosystem.ts). */
function hostOf(website: string): string {
  try {
    return new URL(website).hostname.replace(/^www\./, "");
  } catch {
    return "Website";
  }
}

export function ecosystemCardHtml(entry: EcosystemEntry): string {
  const name = escapeHtml(entry.name);
  const logo = entry.logo
    ? `<img class="eco-logo" src="${escapeHtml(entry.logo)}" alt="" width="48" height="48" loading="lazy">`
    : `<span class="eco-logo" aria-hidden="true">${escapeHtml(entry.name.trim().charAt(0).toUpperCase())}</span>`;
  const uses = entry.uses.map((id) => `<li class="eco-use">${icon(USE_ICONS[id])}${escapeHtml(USES[id])}</li>`).join("");
  const verified = entry.verified ? `<span class="eco-verified">${icon("check")}Verified use: ${escapeHtml(VERIFIED[entry.verified])}</span>` : "";
  const links = [
    `<a href="${escapeHtml(entry.website)}" ${OUT}>${icon("arrow-right")}${escapeHtml(hostOf(entry.website))}</a>`,
    entry.xHandle ? `<a href="https://x.com/${escapeHtml(entry.xHandle)}" ${OUT}>${icon("x-logo")}@${escapeHtml(entry.xHandle)}</a>` : "",
  ].join("");
  return `<article class="eco-card" id="${escapeHtml(entry.slug)}">
  <div class="eco-card__head">${logo}<div><h3>${name}</h3><span class="eco-card__category">${CATEGORY_LABEL[entry.category]}</span></div></div>
  <p>${escapeHtml(entry.description)}</p>
  <ul class="eco-uses" aria-label="How it uses Enclaus">${uses}</ul>
  ${verified}
  <div class="eco-card__links">${links}</div>
</article>`;
}

/** The page's main HTML: the cards, or the empty state when nothing is approved. */
export function ecosystemPageHtml(pageHtml: string, emptyHtml: string, entries: EcosystemEntry[]): string {
  const list = entries.length ? `<div class="eco-grid">${entries.map(ecosystemCardHtml).join("\n")}</div>` : emptyHtml;
  return pageHtml.replace("<!--eco-list-->", () => list);
}
