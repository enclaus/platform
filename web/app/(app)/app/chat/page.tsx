import type { Metadata } from "next";
import { PageHead } from "@/components/PageHead";
import { PrivateChatClient } from "@/components/PrivateChatClient";

export const metadata: Metadata = { title: "Private chat" };

/** Chat with a few OffRouter models, each message encrypted in the browser. Not linked from the menu yet. */
export default function ChatPage() {
  return (
    <>
      <PageHead
        eyebrow="Chat"
        title="Private chat"
        lead="Pick a model and chat. Your messages are encrypted in your browser to an attested OffRouter enclave and the answers are decrypted here. Each model shows which kind of encryption it uses. Our server serves this page; with the free messages it also passes the encrypted message on, and cannot read it."
      />
      <PrivateChatClient />
    </>
  );
}
