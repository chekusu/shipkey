// Who is asking, as Tailscale says.
//
// The node listens on 127.0.0.1 only and `tailscale serve` puts it on the tailnet over HTTPS. For a request from a
// user's device, serve adds Tailscale-User-Login and Tailscale-User-Name (and removes any the client sent, so they
// cannot be forged through serve); for a tagged device (a cloud agent, a CI runner) it adds none, so the node asks
// tailscaled who the address in X-Forwarded-For is (`tailscale whois`). A request that did not come through serve
// (a process on this machine calling 127.0.0.1) is "local".
//
// The identity is a label, shown with a request on the approval page and in the app where today the agent's own
// claim (`account`) is, and a key for rate limits. It approves nothing: every environment still needs the owner's
// passkey, because being on the tailnet means only that a device can reach the node.

export interface Identity {
  kind: "user" | "tagged" | "local" | "unknown";
  label: string;           // "yu@example.com on laptop", "tag:shipkey-agent on cloud-1", "local"
  address: string;         // the tailnet address, or "local"
}

export interface WhoIs {
  node?: string;
  tags?: string[];
  login?: string;
}

export type WhoIsLookup = (address: string) => Promise<WhoIs | null>;

const ADDRESS = /^(100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|fd7a:115c:a1e0:[0-9a-f:]+)$/i;

function shortNode(name: string | undefined): string {
  return String(name ?? "").replace(/\.$/, "").split(".")[0].slice(0, 63);
}

function clean(text: string | null | undefined, max = 120): string {
  return String(text ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
}

export async function identityOf(request: Request, whois: WhoIsLookup): Promise<Identity> {
  const forwarded = clean(request.headers.get("x-forwarded-for")?.split(",")[0]);
  const login = clean(request.headers.get("tailscale-user-login"));
  if (!forwarded) return { kind: "local", label: "local", address: "local" };
  if (!ADDRESS.test(forwarded)) return { kind: "unknown", label: "unknown address", address: forwarded.slice(0, 45) };
  const who = await whois(forwarded).catch(() => null);
  const node = shortNode(who?.node);
  if (login) return { kind: "user", label: node ? `${login} on ${node}` : login, address: forwarded };
  if (who?.tags?.length) return { kind: "tagged", label: `${who.tags.join(",")}${node ? ` on ${node}` : ""}`.slice(0, 160), address: forwarded };
  if (who?.login) return { kind: "user", label: node ? `${who.login} on ${node}` : who.login, address: forwarded };
  return { kind: "unknown", label: node || forwarded, address: forwarded };
}

async function run(args: string[]): Promise<string | null> {
  try {
    const child = Bun.spawn(["tailscale", ...args], { stdout: "pipe", stderr: "ignore" });
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return code === 0 ? out : null;
  } catch {
    return null;
  }
}

// `tailscale whois --json <address>`, kept for five minutes.
export function tailscaleWhois(ttlMs = 5 * 60_000): WhoIsLookup {
  const cache = new Map<string, { at: number; who: WhoIs | null }>();
  return async (address) => {
    const hit = cache.get(address);
    if (hit && Date.now() - hit.at < ttlMs) return hit.who;
    const out = await run(["whois", "--json", address]);
    let who: WhoIs | null = null;
    if (out) {
      try {
        const data = JSON.parse(out);
        who = { node: data?.Node?.Name, tags: Array.isArray(data?.Node?.Tags) ? data.Node.Tags.map(String) : undefined, login: data?.UserProfile?.LoginName };
      } catch { /* not JSON: unknown */ }
    }
    if (cache.size > 1000) cache.clear();
    cache.set(address, { at: Date.now(), who });
    return who;
  };
}

// This machine's name on the tailnet (`tailscale status --json`: Self.DNSName), e.g. keys.example-tailnet.ts.net.
export async function tailnetHost(): Promise<string | null> {
  const out = await run(["status", "--json"]);
  if (!out) return null;
  try {
    const name = String(JSON.parse(out)?.Self?.DNSName ?? "").replace(/\.$/, "");
    return name || null;
  } catch {
    return null;
  }
}
