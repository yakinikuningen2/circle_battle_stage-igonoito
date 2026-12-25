import { forwardLogGacha } from "@/lib/log-gacha-proxy";

type RouteContext = { params: Promise<{ action: string }> };
async function relay(request: Request, { params }: RouteContext) {
  const { action } = await params;
  return forwardLogGacha(request, action, process.env.NEXT_PUBLIC_API_URL);
}

export const GET = relay;
export const POST = relay;
