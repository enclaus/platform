import type { Metadata } from "next";
import { SitePage } from "@/components/SitePage";
import { howItWorks } from "@/content/site-pages";

export const metadata: Metadata = { title: "How it works" };

export default function Page() {
  return <SitePage html={howItWorks} />;
}
