import { fetchGraphSnapshot } from "@/lib/graph-api";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

export async function GET() {
  try {
    const posts = await fetchGraphSnapshot(AbortSignal.timeout(6000));
    return Response.json({ posts }, { headers });
  } catch {
    return Response.json({ error: "GRAPH_UNAVAILABLE" }, { status: 502, headers });
  }
}
