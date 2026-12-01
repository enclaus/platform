import { agentRegistration } from "@/lib/agent-registration";

export const dynamic = "force-static";

export function GET() {
  return Response.json(agentRegistration(), { headers: { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" } });
}
