import { forwardOwnedPost } from "@/lib/owned-post-proxy";

type RouteContext = { params: Promise<{ id: string }> };

async function relay(request: Request, { params }: RouteContext) {
  const { id } = await params;
  return forwardOwnedPost(request, id, process.env.NEXT_PUBLIC_API_URL);
}

export const GET = relay;
export const PATCH = relay;
