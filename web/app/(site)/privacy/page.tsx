import type { Metadata } from "next";
import { SitePage } from "@/components/SitePage";
import { privacy } from "@/content/site-pages";

export const metadata: Metadata = { title: "Privacy" };

export default function Page() {
  return <SitePage html={privacy} />;
}
