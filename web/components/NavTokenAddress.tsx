"use client";
// The token contract address in the site navbar: "CA 0x1234…abcd" plus a copy icon. Click copies
// the full address. Renders nothing until /api/token returns an address (before launch: never).
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/Icon";
import { writeClipboard } from "@/lib/client/clipboard";

export function NavTokenAddress() {
  const [address, setAddress] = useState<string | null>(null);
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    let active = true;
    fetch("/api/token")
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { address?: string | null } | null) => {
        if (active && typeof body?.address === "string") setAddress(body.address);
      })
      .catch(() => {}); // no address shown is the safe outcome
    return () => {
      active = false;
      clearTimeout(timer.current);
    };
  }, []);

  if (!address) return null;

  const onClick = async () => {
    setStatus((await writeClipboard(address)) ? "copied" : "failed");
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setStatus("idle"), 2000);
  };

  return (
    <button className="nav-ca" type="button" onClick={onClick} title={address} aria-label={`Copy the token contract address ${address}`}>
      <span className="nav-ca__label">CA</span>
      <code className="nav-ca__address">
        {status === "copied" ? "Copied" : status === "failed" ? "Copy failed" : `${address.slice(0, 6)}…${address.slice(-4)}`}
      </code>
      <Icon name="copy" />
    </button>
  );
}
