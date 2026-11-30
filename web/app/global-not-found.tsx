// The branded 404 for any unknown URL (both root layouts are bypassed for it).
import type { Metadata } from "next";
import "./styles/base.css";
import "./styles/site.css";
import { FontLinks } from "@/lib/fonts";

export const metadata: Metadata = { title: "Not found · Enclaus" };

export default function GlobalNotFound() {
  return (
    <html lang="en">
      <head>
        <FontLinks />
      </head>
      <body>
        <main className="not-found">
          <div>
            <div className="code" aria-hidden="true">404</div>
            <h1 className="display">This Page Is Sealed. Or Gone.</h1>
            <p>We could not find what you asked for. The task you want may be in the app.</p>
            <div style={{ display: "flex", gap: 12, justifyContent: "center", flexWrap: "wrap" }}>
              <a className="button button--ink chamfer" href="/">Back to home</a>
              <a className="button button--outline chamfer" href="/app">Go to app</a>
            </div>
          </div>
        </main>
      </body>
    </html>
  );
}
