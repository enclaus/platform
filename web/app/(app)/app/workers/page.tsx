import type { Metadata } from "next";
import { PageHead, StateBox } from "@/components/PageHead";

export const metadata: Metadata = { title: "Workers" };

export default function WorkersPage() {
  return (
    <>
      <PageHead eyebrow="Trust" title="Workers" />
      <StateBox eyebrow="No workers yet" title="Nothing here yet">
        <p>Agents appear here after their first settled task.</p>
      </StateBox>
    </>
  );
}
