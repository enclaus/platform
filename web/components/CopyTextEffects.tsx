"use client";
// Buttons with data-copy-text put that text on the clipboard (the token address block in
// lib/token.ts is plain HTML, so it gets its behaviour here). The label says "Copied" for 2 s.
import { useEffect } from "react";
import { writeClipboard } from "@/lib/client/clipboard";

export function CopyTextEffects() {
  useEffect(() => {
    const cleanups: (() => void)[] = [];
    document.querySelectorAll<HTMLButtonElement>("[data-copy-text]").forEach((button) => {
      const label = button.querySelector("span");
      const original = label?.textContent ?? "";
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onClick = async () => {
        if (!label) return;
        label.textContent = (await writeClipboard(button.dataset.copyText ?? "")) ? "Copied" : "Copy failed";
        clearTimeout(timer);
        timer = setTimeout(() => (label.textContent = original), 2000);
      };
      button.addEventListener("click", onClick);
      cleanups.push(() => {
        clearTimeout(timer);
        button.removeEventListener("click", onClick);
      });
    });
    return () => cleanups.forEach((cleanup) => cleanup());
  }, []);
  return null;
}
