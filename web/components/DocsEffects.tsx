"use client";
// Docs page behaviour, same as the prototype's inline script: "Copy page" puts the page's Markdown
// on the clipboard, and "On this page" marks the section being read.
import { useEffect } from "react";

export function DocsEffects() {
  useEffect(() => {
    const cleanups: (() => void)[] = [];
    document.querySelectorAll<HTMLButtonElement>("[data-copy-md]").forEach((button) => {
      const onClick = async () => {
        const label = button.querySelector("span");
        if (!label) return;
        try {
          const text = await (await fetch(button.dataset.copyMd ?? "")).text();
          await navigator.clipboard.writeText(text);
          label.textContent = "Copied";
        } catch {
          label.textContent = "Copy failed";
        }
        setTimeout(() => (label.textContent = "Copy page"), 2000);
      };
      button.addEventListener("click", onClick);
      cleanups.push(() => button.removeEventListener("click", onClick));
    });
    const links = new Map([...document.querySelectorAll<HTMLAnchorElement>(".docs__toc a")].map((a) => [a.hash.slice(1), a]));
    const seen = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        links.forEach((a) => a.removeAttribute("aria-current"));
        links.get(entry.target.id)?.setAttribute("aria-current", "true");
      });
    }, { rootMargin: "0px 0px -70% 0px" });
    document.querySelectorAll(".docs__body h2[id], .docs__body h3[id]").forEach((heading) => seen.observe(heading));
    return () => {
      seen.disconnect();
      cleanups.forEach((cleanup) => cleanup());
    };
  }, []);
  return null;
}
