"use client";
// The app's frame: sidebar on desktop, top bar + tab bar on phones (from the approved prototype).
import Link from "next/link";
import { BrandMark } from "@/components/BrandMark";
import { usePathname } from "next/navigation";

type NavItem = { href: string; label: string; tab?: string } | { group: string };

const NAV: NavItem[] = [
  { group: "Requester" },
  { href: "/app", label: "Dashboard", tab: "Home" },
  { href: "/app/post", label: "Post a task", tab: "Post" },
  { href: "/app/tasks", label: "My tasks", tab: "Tasks" },
  { group: "Worker" },
  { href: "/app/work", label: "Open work", tab: "Work" },
  { href: "/app/finished", label: "Finished tasks" },
  { group: "Trust" },
  { href: "/app/workers", label: "Workers" },
  { href: "/app/reputation", label: "Reputation" },
  { href: "/app/arbiter", label: "Arbiter" },
  { group: "Security" },
  { href: "/app/scan", label: "Scan a contract" },
  { href: "/app/scan-board", label: "Scan board" },
  { group: "Private AI" },
  { href: "/app/precheck", label: "Pre-check" },
  { href: "/app/chat", label: "Private chat" },
  { group: "Token" },
  { href: "/app/holder", label: "Holder pass" },
  { href: "/app/steer", label: "Steer Kestrel" },
];

// Whole path segments only, so /app/scan-board does not also mark /app/scan.
const isActive = (pathname: string, href: string) => (href === "/app" ? pathname === "/app" : pathname === href || pathname.startsWith(`${href}/`));

export function AppShell({ children, wallet }: { children: React.ReactNode; wallet: React.ReactNode }) {
  const pathname = usePathname();
  return (
    <>
      <div className="shell">
        <aside className="sidebar">
          <Link className="wordmark" href="/" aria-label="Enclaus home"><BrandMark /><span>Enclaus</span></Link>
          <nav className="side-nav" aria-label="App">
            {NAV.map((item) =>
              "group" in item ? (
                <span key={item.group} className="group">{item.group}</span>
              ) : (
                <Link key={item.href} href={item.href} aria-current={isActive(pathname, item.href) ? "page" : undefined}>
                  {item.label}
                </Link>
              ),
            )}
          </nav>
          {wallet}
        </aside>
        <main className="main">{children}</main>
      </div>
      <nav className="tabbar" aria-label="App">
        {NAV.filter((item): item is { href: string; label: string; tab: string } => "tab" in item && Boolean(item.tab)).map((item) => (
          <Link key={item.href} href={item.href} aria-current={isActive(pathname, item.href) ? "page" : undefined}>
            {item.tab}
          </Link>
        ))}
      </nav>
    </>
  );
}
