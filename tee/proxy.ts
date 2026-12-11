/**
 * One HTTP + WebSocket forwarder, shared by both ends of the private link.
 *
 *   gate.ts  (inside the enclave)   checks the access token, forwards to Convex
 *   link.ts  (on the advisor's PC)  adds the token, forwards to the enclave
 *
 * Convex needs both halves: queries and mutations from the CLI and the bridge
 * are plain HTTP, and the page's live subscriptions are one long WebSocket.
 * Bun's client WebSocket can send headers, which a browser's cannot. That is
 * why the token goes on in link.ts and never reaches the page.
 *
 * Bun built-ins only. This file is bundled into the measured compose file, so
 * anything it imports becomes part of what the enclave attests to.
 */

import type { Server, ServerWebSocket } from "bun";

/** Where one request goes. `headers` are added; `drop` are removed. */
export type Target = {
  base: string;
  headers?: Record<string, string>;
  drop?: string[];
};

type Pipe = {
  url: string;
  headers: Record<string, string>;
  protocols: string[];
  upstream?: WebSocket;
  queue: (string | ArrayBuffer | Uint8Array)[];
  closed: boolean;
};

/* Hop-by-hop headers describe one connection, not the request, so they never
   cross a proxy (RFC 9110 §7.6.1). `host` is rebuilt from the target URL. */
const HOP = [
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "host",
  "content-length",
];

const WS_ONLY = [
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-accept",
  "sec-websocket-protocol",
];

function joinUrl(base: string, path: string, search: string): string {
  return base.replace(/\/+$/, "") + path + search;
}

function outgoingHeaders(req: Request, target: Target, extraDrop: string[] = []): Headers {
  const out = new Headers(req.headers);
  for (const name of [...HOP, ...extraDrop, ...(target.drop ?? [])]) out.delete(name);
  for (const [k, v] of Object.entries(target.headers ?? {})) out.set(k, v);
  return out;
}

/** Plain HTTP: buffered body, upstream bytes passed through untouched. */
export async function forwardHttp(req: Request, target: Target, path: string, search: string): Promise<Response> {
  const method = req.method.toUpperCase();
  const body = method === "GET" || method === "HEAD" ? undefined : await req.arrayBuffer();
  let upstream: Response;
  try {
    upstream = await fetch(joinUrl(target.base, path, search), {
      method,
      headers: outgoingHeaders(req, target),
      body,
      redirect: "manual",
      // Keep the upstream's own encoding. Decompressing here and passing on
      // its content-encoding header would make the client decode twice.
      decompress: false,
    });
  } catch {
    return new Response("upstream unreachable", { status: 502 });
  }
  const headers = new Headers(upstream.headers);
  for (const name of ["connection", "keep-alive", "transfer-encoding"]) headers.delete(name);
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
}

export function isUpgrade(req: Request): boolean {
  return (req.headers.get("upgrade") ?? "").toLowerCase() === "websocket";
}

/**
 * Hand a WebSocket upgrade to `server`; the `websocket` handlers below then
 * open the upstream socket and pipe frames both ways.
 */
export function upgrade(req: Request, server: Server<Pipe>, target: Target, path: string, search: string): Response | undefined {
  const wsBase = target.base.replace(/^http/, "ws");
  const protocols = (req.headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  const headers: Record<string, string> = {};
  outgoingHeaders(req, target, WS_ONLY).forEach((v, k) => {
    headers[k] = v;
  });
  const data: Pipe = { url: joinUrl(wsBase, path, search), headers, protocols, queue: [], closed: false };
  const ok = server.upgrade(req, {
    data,
    headers: protocols[0] ? { "sec-websocket-protocol": protocols[0] } : undefined,
  });
  return ok ? undefined : new Response("websocket upgrade failed", { status: 400 });
}

/** Close codes a peer may legally send (1005, 1006 and 1015 are reserved). */
function sendable(code: number): number {
  if (code === 1000 || (code >= 1001 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999)) {
    return code;
  }
  return 1000;
}

export const websocket = {
  open(ws: ServerWebSocket<Pipe>): void {
    const pipe = ws.data;
    // Bun's client WebSocket takes headers; the type predates that option.
    const init = { headers: pipe.headers, protocols: pipe.protocols } as unknown as string[];
    const up = new WebSocket(pipe.url, init);
    up.binaryType = "arraybuffer";
    pipe.upstream = up;
    up.onopen = () => {
      for (const msg of pipe.queue) up.send(msg);
      pipe.queue = [];
    };
    up.onmessage = (e: MessageEvent) => {
      ws.send(e.data as string | ArrayBuffer);
    };
    up.onclose = (e: CloseEvent) => {
      if (!pipe.closed) {
        pipe.closed = true;
        ws.close(sendable(e.code), e.reason.slice(0, 120));
      }
    };
    up.onerror = () => {
      if (!pipe.closed) {
        pipe.closed = true;
        ws.close(1011, "upstream error");
      }
    };
  },
  message(ws: ServerWebSocket<Pipe>, msg: string | Buffer): void {
    const up = ws.data.upstream;
    const frame = typeof msg === "string" ? msg : new Uint8Array(msg);
    if (up && up.readyState === WebSocket.OPEN) up.send(frame);
    else ws.data.queue.push(frame);
  },
  close(ws: ServerWebSocket<Pipe>, code: number, reason: string): void {
    ws.data.closed = true;
    const up = ws.data.upstream;
    if (up && (up.readyState === WebSocket.OPEN || up.readyState === WebSocket.CONNECTING)) {
      up.close(sendable(code), reason.slice(0, 120));
    }
  },
};

export type { Pipe };
