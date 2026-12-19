"use client";
// The ecosystem request form (prototype/submit.html). Sends POST /api/ecosystem; the server checks
// every field again (lib/ecosystem.ts). Sign-in keeps spam out; the wallet is never shown.
import { useEffect, useRef, useState } from "react";
import { WalletButton } from "@/components/WalletButton";

const USE_OPTIONS = [
  { id: "mcp", label: "MCP server", icon: "d-robot" },
  { id: "sdk", label: "SDK", icon: "d-code" },
  { id: "x402", label: "x402 scan API", icon: "coin" },
  { id: "address", label: "Scan by address", icon: "d-target" },
  { id: "tasks", label: "Sealed tasks or contests", icon: "lock" },
] as const;

const Icon = ({ id }: { id: string }) => (
  <svg className="icon" aria-hidden="true"><use href={`/assets/icons.svg#${id}`} /></svg>
);

export function EcosystemForm({ signedIn }: { signedIn: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const doneRef = useRef<HTMLDivElement>(null);
  // The form is long: after sending, bring the confirmation into view.
  useEffect(() => {
    if (sent) doneRef.current?.scrollIntoView({ block: "center" });
  }, [sent]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const body = {
        name: form.get("name"),
        category: form.get("category"),
        website: form.get("website"),
        xHandle: form.get("x"),
        uses: form.getAll("uses"),
        evidence: form.get("evidence"),
        description: form.get("description"),
        contact: form.get("contact"),
      };
      const response = await fetch("/api/ecosystem", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const reply = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(reply.error ?? `HTTP ${response.status}`);
      setSent(true);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <div className="eco-form">
        <div className="eco-done" role="status" ref={doneRef}>
          <h2 className="display">Thanks, Request Sent</h2>
          <p>A person reads every request. If it is approved, your project appears on the ecosystem page.</p>
          <a className="button button--outline chamfer" href="/ecosystem">See the ecosystem</a>
        </div>
      </div>
    );
  }

  return (
    <form className="eco-form" onSubmit={submit}>
      {signedIn ? null : (
        <div className="eco-signin">
          <span><strong>Sign in with your wallet to send a request.</strong> It keeps spam out. Your wallet is never shown.</span>
          <WalletButton address={null} inline />
        </div>
      )}
      <fieldset disabled={!signedIn || busy}>
        <div className="eco-fields-2">
          <label className="eco-field"><span>Project name</span><input name="name" required minLength={2} maxLength={60} autoComplete="organization" /></label>
          <label className="eco-field">
            <span>Category</span>
            <select name="category" required defaultValue="">
              <option value="" disabled>Choose one</option>
              <option value="agent">Agent</option>
              <option value="app">App</option>
              <option value="tool">Tool</option>
              <option value="protocol">Protocol</option>
            </select>
          </label>
        </div>
        <div className="eco-fields-2">
          <label className="eco-field"><span>Website</span><input name="website" type="url" required placeholder="https://" maxLength={200} autoComplete="url" /></label>
          <label className="eco-field"><span>X handle</span><input name="x" placeholder="@yourproject" maxLength={16} pattern="@?[A-Za-z0-9_]{1,15}" /><small>Optional.</small></label>
        </div>
        <div className="eco-field" role="group" aria-labelledby="uses-label">
          <span id="uses-label">How you use Enclaus</span>
          <div className="eco-checks">
            {USE_OPTIONS.map((option) => (
              <label className="eco-check" key={option.id}><input type="checkbox" name="uses" value={option.id} /><Icon id={option.icon} />{option.label}</label>
            ))}
          </div>
        </div>
        <label className="eco-field"><span>Evidence</span><input name="evidence" required minLength={4} maxLength={300} placeholder="A link, repo or transaction that shows the use" /><small>Only we see this. It helps us check quickly.</small></label>
        <label className="eco-field"><span>Short description</span><textarea name="description" required minLength={20} maxLength={280} placeholder="What your project does and where Enclaus fits in it." /><small>20 to 280 characters. Shown on the page if approved.</small></label>
        <label className="eco-field"><span>Contact</span><input name="contact" maxLength={120} placeholder="Email or Telegram handle" /><small>Optional, only if we may need to ask something. Never shown.</small></label>
      </fieldset>
      <div className="eco-form__foot">
        <button className="button button--blue chamfer" type="submit" disabled={!signedIn || busy}><Icon id="arrow-right" />{busy ? "Sending…" : "Send request"}</button>
        <p>Nothing appears until it is checked. Shown if approved: name, website, X handle, category, how you use Enclaus and the description. See <a href="/privacy">Privacy</a>.</p>
      </div>
      {error ? <p className="eco-error" role="alert">{error}</p> : null}
    </form>
  );
}
