interface CloudflareHibernatableWebSocket {
  send(message: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(attachment: unknown): void;
  deserializeAttachment(): unknown;
}

declare module "cloudflare:workers" {
  export type HibernatableWebSocket = CloudflareHibernatableWebSocket;

  export interface DurableObjectState {
    acceptWebSocket(ws: HibernatableWebSocket, tags?: string[]): void;
    getWebSockets(tag?: string): HibernatableWebSocket[];
    setWebSocketAutoResponse(maybeReqResp?: WebSocketRequestResponsePair): void;
  }

  export class DurableObject<Env = Record<string, unknown>> {
    protected readonly ctx: DurableObjectState;
    protected readonly env: Env;

    constructor(ctx: DurableObjectState, env: Env);
    fetch(request: Request): Response | Promise<Response>;
    webSocketMessage(
      ws: HibernatableWebSocket,
      message: string | ArrayBuffer,
    ): void | Promise<void>;
    webSocketClose(
      ws: HibernatableWebSocket,
      code: number,
      reason: string,
      wasClean: boolean,
    ): void | Promise<void>;
    webSocketError(ws: HibernatableWebSocket, error: unknown): void | Promise<void>;
  }
}

declare class WebSocketRequestResponsePair {
  constructor(request: string, response: string);
  readonly request: string;
  readonly response: string;
}

declare class WebSocketPair {
  0: CloudflareHibernatableWebSocket;
  1: CloudflareHibernatableWebSocket;
}

interface ResponseInit {
  webSocket?: CloudflareHibernatableWebSocket;
}

interface CloudflareHtmlElement {
  getAttribute(name: string): string | null;
}

interface CloudflareHtmlElementHandler {
  element?(element: CloudflareHtmlElement): void | Promise<void>;
}

interface CloudflareHtmlRewriter {
  on(selector: string, handlers: CloudflareHtmlElementHandler): CloudflareHtmlRewriter;
  transform(response: Response): Response;
}

declare const HTMLRewriter: (new () => CloudflareHtmlRewriter) | undefined;
