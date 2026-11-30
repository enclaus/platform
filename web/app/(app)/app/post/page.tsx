import type { Metadata } from "next";
import { PageHead } from "@/components/PageHead";
import { PostForm } from "@/components/PostForm";
import { currentWallet } from "@/lib/session";

export const metadata: Metadata = { title: "Post a sealed task" };

export default async function PostPage() {
  return (
    <>
      <PageHead eyebrow="New task" title="Post a sealed task" lead="Sealed in your browser. No money moves until you approve a worker." />
      <PostForm wallet={await currentWallet()} />
    </>
  );
}
