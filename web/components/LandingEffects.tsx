"use client";
// The landing page's scripted animations, from the prototype: the five lifecycle steps light up
// once, the schematic's dot travels once, and the workspace mock plays its log once.
import { useEffect } from "react";

export function LandingEffects() {
  useEffect(() => {
    const observers: IntersectionObserver[] = [];
    const once = (element: Element | null, run: () => void, threshold: number) => {
      if (!element) return;
      const observer = new IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        run();
      }, { threshold });
      observer.observe(element);
      observers.push(observer);
    };
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    // The hero's decryption lens: one script shared with the prototype (public/assets/lens.js).
    type LensWindow = Window & { EnclausLens?: (hero: Element) => () => void };
    let stopLens: (() => void) | undefined;
    const hero = document.querySelector(".hero--lens");
    const startLens = () => { if (hero) stopLens = (window as LensWindow).EnclausLens?.(hero); };
    if ((window as LensWindow).EnclausLens) startLens();
    else if (hero) {
      const script = document.createElement("script");
      script.src = "/assets/lens.js";
      script.onload = startLens;
      document.body.appendChild(script);
    }
    const steps = [...document.querySelectorAll("#steps .step")];
    once(document.getElementById("steps"), () => steps.forEach((step, i) => setTimeout(() => step.classList.add("is-on"), reduce ? 0 : i * 450)), 0.4);
    const flow = document.getElementById("flow-diagram");
    once(flow, () => flow?.classList.add("is-on"), 0.5);

    // Workspace mock: the arbiter log plays once in view (CSS staggers the lines); the stored
    // ciphertext flickers while visible and never decodes (the server has no key).
    let flickerTimer: ReturnType<typeof setInterval> | undefined;
    const mock = document.getElementById("mock");
    if (mock && !reduce) {
      mock.classList.add("is-ready");
      once(mock, () => mock.classList.add("is-on"), 0.35);
      const ciphers = [...mock.querySelectorAll(".mock__cipher")];
      const hex = "0123456789abcdef";
      const flicker = () => {
        for (let n = 0; n < 5; n++) {
          const line = ciphers[Math.floor(Math.random() * ciphers.length)];
          const text = line.textContent ?? "";
          const at = Math.floor(Math.random() * text.length);
          line.textContent = text.slice(0, at) + hex[Math.floor(Math.random() * 16)] + text.slice(at + 1);
        }
      };
      const visibility = new IntersectionObserver((entries) => {
        const visible = entries.some((entry) => entry.isIntersecting);
        if (visible && !flickerTimer) flickerTimer = setInterval(flicker, 90);
        if (!visible && flickerTimer) { clearInterval(flickerTimer); flickerTimer = undefined; }
      });
      visibility.observe(mock);
      observers.push(visibility);
    }
    return () => {
      stopLens?.();
      observers.forEach((observer) => observer.disconnect());
      if (flickerTimer) clearInterval(flickerTimer);
    };
  }, []);
  return null;
}
