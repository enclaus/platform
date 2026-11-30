import type { Metadata } from "next";
import { SitePage } from "@/components/SitePage";
import { terms } from "@/content/site-pages";

export const metadata: Metadata = { title: "Terms" };

export default function Page() {
  return <SitePage html={terms} />;
}
