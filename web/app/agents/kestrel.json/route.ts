import { kestrelRegistration } from "@/lib/agent-registration";

export const dynamic = "force-static";

export function GET() {
  return Response.json(kestrelRegistration(), { headers: { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" } });
}
