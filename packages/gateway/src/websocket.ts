// WebSocket APIs (OpenAI Realtime, ElevenLabs streaming, ...). The handshake goes through the same checks as any request
// (token, provider, revocation list, rules, rate limit: once per connection). The gateway then relays the connection
// itself instead of handing the provider's socket to the agent, so it can close it when the grant token expires or is
// revoked, and log how long it lasted. An open connection is checked against the revocation list every few minutes
// (WS_RECHECK_SECONDS), so a revoked token's connection ends within that time rather than at the token's expiry.

// The parts of a Workers WebSocket the relay uses.
export interface Socket {
  accept(): void;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message" | "close" | "error", listener: (event: any) => void): void;
}

// Workers' WebSocketPair and 101 response, replaceable in tests (other runtimes have neither).
export const runtime = {
  available: () => typeof (globalThis as any).WebSocketPair === "function",
  pair(): [Socket, Socket] {
    const pair = new (globalThis as any).WebSocketPair();
    return [pair[0], pair[1]];
  },
  respond(client: Socket, protocol: string | null): Response {
    return new Response(null, { status: 101, webSocket: client, headers: protocol ? { "sec-websocket-protocol": protocol } : {} } as ResponseInit);
  },
  setTimer: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clearTimer: (timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>)
};

// Close codes a peer may send (1005, 1006 and 1015 only describe what happened; others are not defined).
function sendable(code: unknown, fallback: number): number {
  const n = Number(code);
  if (n === 1000 || (n >= 1001 && n <= 1003) || (n >= 1007 && n <= 1014) || (n >= 3000 && n <= 4999)) return n;
  return fallback;
}

// A close reason is at most 123 bytes.
function shortReason(reason: unknown): string {
  let text = typeof reason === "string" ? reason : "";
  while (new TextEncoder().encode(text).length > 123) text = text.slice(0, -1);
  return text;
}

export interface RelayLog {
  closedBy: "agent" | "provider" | "expiry" | "revoked" | "error";
  code: number;
  seconds: number;
  toProvider: number;
  toAgent: number;
}

// The longest single timer: delays beyond a signed 32-bit number of milliseconds (24.8 days) are not portable (Node
// fires them at once), and a product token can have a year left.
export const MAX_TIMER_MS = 2_000_000_000;

// Relays between the agent and the provider's socket until either side closes, the token expires, or `revoked` (asked
// every recheckMs while the connection is open) says the grant was revoked. Returns the 101 response for the agent.
export function relay(upstream: Socket, options: {
  expiresAt: number; now: () => number; protocol: string | null; log: (entry: RelayLog) => void;
  revoked?: () => Promise<boolean>; recheckMs?: number;
}): Response {
  const [client, server] = runtime.pair();
  const started = options.now();
  let toProvider = 0;
  let toAgent = 0;
  let done = false;
  let timer: unknown = null;
  const finish = (closedBy: RelayLog["closedBy"], code: number, reason: string) => {
    if (done) return;
    done = true;
    if (timer !== null) runtime.clearTimer(timer);
    for (const socket of [server, upstream]) {
      try { socket.close(code, reason); } catch { /* already closed */ }
    }
    options.log({ closedBy, code, seconds: Math.round((options.now() - started) / 1000), toProvider, toAgent });
  };
  upstream.accept();
  server.accept();
  server.addEventListener("message", (event) => {
    toProvider++;
    try { upstream.send(event.data); } catch { finish("error", 1011, "provider connection failed"); }
  });
  upstream.addEventListener("message", (event) => {
    toAgent++;
    try { server.send(event.data); } catch { finish("error", 1011, "agent connection failed"); }
  });
  server.addEventListener("close", (event) => finish("agent", sendable(event?.code, 1000), shortReason(event?.reason)));
  upstream.addEventListener("close", (event) => finish("provider", sendable(event?.code, 1011), shortReason(event?.reason)));
  server.addEventListener("error", () => finish("error", 1011, "agent connection failed"));
  upstream.addEventListener("error", () => finish("error", 1011, "provider connection failed"));
  const recheckMs = options.revoked && (options.recheckMs ?? 0) > 0 ? options.recheckMs! : Infinity;
  const arm = () => {
    timer = runtime.setTimer(tick, Math.max(0, Math.min(options.expiresAt - options.now(), recheckMs, MAX_TIMER_MS)));
  };
  const tick = () => {
    timer = null;
    if (done) return;
    if (options.now() >= options.expiresAt) return finish("expiry", 1008, "grant token expired");
    if (recheckMs === Infinity) return arm();
    // A check that throws counts as "cannot tell", like a revocation list that cannot be read: the connection ends.
    options.revoked!().catch(() => true).then((revoked) => {
      if (done) return;
      if (revoked) finish("revoked", 1008, "grant revoked");
      else arm();
    });
  };
  arm();
  return runtime.respond(client, options.protocol);
}

// The request asks for a WebSocket.
export function isUpgrade(request: Request): boolean {
  return (request.headers.get("upgrade") || "").toLowerCase() === "websocket";
}

// Subprotocols the agent offered, as listed.
export function offeredProtocols(request: Request): string[] {
  return (request.headers.get("sec-websocket-protocol") || "").split(",").map((item) => item.trim()).filter(Boolean);
}
