import { forwardLogAuth } from "@/lib/log-auth-proxy";

type RouteContext = { params: Promise<{ action: string }> };

async function relay(request: Request, { params }: RouteContext) {
  const { action } = await params;
  return forwardLogAuth(request, action, process.env.NEXT_PUBLIC_API_URL);
}

export const GET = relay;
export const POST = relay;
