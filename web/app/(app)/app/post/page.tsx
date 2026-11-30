import type { Metadata } from "next";
import { PageHead } from "@/components/PageHead";
import { type PostPreset, PostForm } from "@/components/PostForm";
import { currentWallet } from "@/lib/session";

export const metadata: Metadata = { title: "Post a sealed task" };

type Search = Record<string, string | string[] | undefined>;
const TEMPLATES = ["funds-leave", "role-taken", "invariant"] as const;

/** Reads optional starting values from the link (?summary=&template=&getter=&scenarioEth=&bounty=&attempts=). Anything odd is ignored. */
function presetFrom(search: Search): PostPreset {
  const text = (key: string, pattern: RegExp, max = 280) => {
    const value = search[key];
    return typeof value === "string" && value.length <= max && pattern.test(value) ? value : undefined;
  };
  const template = text("template", /^[a-z-]+$/);
  const attempts = Number(text("attempts", /^\d{1,2}$/));
  return {
    summary: text("summary", /^[^<>]{3,280}$/),
    template: TEMPLATES.find((t) => t === template),
    getter: text("getter", /^[A-Za-z_][A-Za-z0-9_]*\(\)$/, 64),
    scenarioEth: text("scenarioEth", /^\d+(\.\d+)?$/, 20),
    bounty: text("bounty", /^\d+(\.\d{1,6})?$/, 12),
    attempts: [1, 2, 3, 5, 10].includes(attempts) ? attempts : undefined,
  };
}

export default async function PostPage({ searchParams }: { searchParams: Promise<Search> }) {
  return (
    <>
      <PageHead eyebrow="New task" title="Post a sealed task" lead="Sealed in your browser. No money moves until you approve a worker." />
      <PostForm wallet={await currentWallet()} preset={presetFrom(await searchParams)} />
    </>
  );
}
