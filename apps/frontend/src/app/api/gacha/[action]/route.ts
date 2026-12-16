import { forwardWebGacha } from "@/lib/web-gacha-proxy";
type RouteContext = { params: Promise<{ action: string }> };
export async function POST(request: Request, { params }: RouteContext) {
  return forwardWebGacha(request, (await params).action, process.env.NEXT_PUBLIC_API_URL);
}
