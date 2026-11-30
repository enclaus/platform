"use client";
// Page texture over the marketing site (after rig.ai): animated grain, scanlines and a faint colour
// fringe. Same markup as the prototype (prototype/assets/layout.js). Styles: .page-texture in base.css.
import { useEffect, useRef } from "react";

export function PageTexture() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // SMIL animation cannot be paused from CSS, so drop it for people who prefer reduced motion.
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) ref.current?.querySelector("animate")?.remove();
  }, []);
  return (
    <div className="page-texture" aria-hidden="true" ref={ref}>
      <svg>
        <filter id="page-grain" x="0" y="0" width="100%" height="100%">
          <feTurbulence type="fractalNoise" baseFrequency="0.4" numOctaves={4} stitchTiles="stitch" seed="0">
            <animate attributeName="seed" from="0" to="100" dur="10s" repeatCount="indefinite" />
          </feTurbulence>
          <feColorMatrix type="matrix" values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  1 0 0 0 0" />
        </filter>
      </svg>
      <div className="page-texture__grain" />
      <div className="page-texture__scan" />
      <div className="page-texture__fringe" />
    </div>
  );
}
