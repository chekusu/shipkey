// The domain part of a plan: register a new domain with Cloudflare Registrar, paid by the account's default payment
// method, after the owner approved the exact domain and price with a passkey.
//
// An agent may ask for a domain; it never holds a token that can buy one. Asking checks the domain and its price with
// the Registrar API (POST /registrar/domain-check) and puts both into the plan, so the passkey signs "this domain, for
// these years, at this price". The approval checks again right before it registers and stops when the domain is gone
// or the price went up. A registration charges the card and cannot be undone, so it is sent at most once per request:
// whatever happens after the POST (an error, a timeout, a 202) is only ever polled, never sent again.
//
// Cloudflare Registrar API (beta, 2026): https://developers.cloudflare.com/registrar/registrar-api/

export interface DomainSpec {
  name: string;               // lowercase, ASCII (punycode for IDNs)
  years: number;              // 1-10
  autoRenew: boolean;         // renewals charge the card up to 30 days before expiry; off unless asked
  privacy: "redaction";       // WHOIS redaction, always
  currency: string;           // as the check answered, e.g. "USD"
  registrationCost: string;   // first year, as the check answered
  renewalCost: string;        // each further year
  total: string;              // registrationCost + renewalCost * (years - 1), two decimals: what the passkey approves
}

export class DomainSpecError extends Error {}

export interface Registrar {
  api: string;
  accountId: string;
  token: string;
}

export interface DomainCheck {
  name: string;
  registrable: boolean;
  reason?: string;
  tier?: string;
  pricing?: { currency: string; registration_cost: string; renewal_cost: string };
}

// The states the provisioner keeps for an approved domain.
export type DomainState = "registering" | "registered" | "failed" | "action_required";

const FIELDS = ["name", "years", "autoRenew", "privacy", "currency", "registrationCost", "renewalCost", "total"];
// A registrable name: labels of letters, digits and dashes, at least one dot, a letter-only (or xn--) top-level label.
const DOMAIN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
const MONEY = /^\d{1,7}(?:\.\d{1,4})?$/;

const fail = (message: string): never => { throw new DomainSpecError(`domain: ${message}`); };

/** What the asker sends: {name, years?, autoRenew?}. null when the request has no domain block. */
export function parseDomainAsk(raw: unknown): { name: string; years: number; autoRenew: boolean } | null {
  if (raw === undefined || raw === null) return null;
  const input = typeof raw === "string" ? { name: raw } : raw;
  if (typeof input !== "object" || Array.isArray(input)) fail("a domain name or {name, years, autoRenew}");
  const o = input as Record<string, unknown>;
  for (const key of Object.keys(o)) if (!["name", "years", "autoRenew"].includes(key)) fail(`unknown field ${key}`);
  const name = String(o.name ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!DOMAIN.test(name)) fail("name: a domain such as example.com");
  const years = o.years === undefined ? 1 : Number(o.years);
  if (!Number.isInteger(years) || years < 1 || years > 10) fail("years: 1-10");
  if (o.autoRenew !== undefined && typeof o.autoRenew !== "boolean") fail("autoRenew must be true or false");
  return { name, years, autoRenew: o.autoRenew === true };
}

// Money as integer ten-thousandths, so sums and comparisons are exact.
export function money(value: string): number {
  if (!MONEY.test(value)) throw new DomainSpecError(`domain: price ${JSON.stringify(value).slice(0, 40)} is not a number`);
  const [whole, frac = ""] = value.split(".");
  return Number(whole) * 10_000 + Number(frac.padEnd(4, "0"));
}
const show = (units: number) => (units / 10_000).toFixed(2);

/** The plan's domain from the ask and a check answer. Throws when it cannot be bought here. */
export function domainSpec(ask: { name: string; years: number; autoRenew: boolean }, check: DomainCheck | undefined, maxTotal: number | null): DomainSpec {
  if (!check || check.name?.toLowerCase() !== ask.name) fail(`Cloudflare did not answer for ${ask.name}`);
  if (!check!.registrable) fail(`${ask.name} cannot be registered here (${check!.reason ?? "unavailable"})`);
  if (check!.tier && check!.tier !== "standard") fail(`${ask.name} is a ${check!.tier} domain; only standard prices are bought here`);
  const p = check!.pricing;
  if (!p || !p.currency) fail(`Cloudflare gave no price for ${ask.name}`);
  const reg = money(String(p!.registration_cost));
  const renew = money(String(p!.renewal_cost));
  const total = reg + renew * (ask.years - 1);
  const currency = String(p!.currency).toUpperCase();
  if (maxTotal !== null) {
    if (currency !== "USD") fail(`${ask.name} is priced in ${currency}; the limit here is in USD`);
    if (total > maxTotal * 10_000) fail(`${ask.name} costs ${show(total)} USD for ${ask.years} year(s), over the limit of ${maxTotal} USD`);
  }
  return {
    name: ask.name, years: ask.years, autoRenew: ask.autoRenew, privacy: "redaction", currency,
    registrationCost: show(reg), renewalCost: show(renew), total: show(total)
  };
}

/** JSON in a fixed key order: what the plan hash covers. */
export function domainCanonical(spec: DomainSpec): string {
  return JSON.stringify(Object.fromEntries(FIELDS.map((k) => [k, (spec as unknown as Record<string, unknown>)[k]])));
}

/** Why the approved plan can no longer be carried out as signed, or null when it still can. */
export function priceDrift(spec: DomainSpec, check: DomainCheck | undefined): string | null {
  if (!check || !check.registrable) return `${spec.name} is no longer available (${check?.reason ?? "no answer"})`;
  if (check.tier && check.tier !== "standard") return `${spec.name} is now a ${check.tier} domain`;
  const p = check.pricing;
  if (!p || String(p.currency).toUpperCase() !== spec.currency) return `${spec.name} is no longer priced in ${spec.currency}`;
  const reg = money(String(p.registration_cost));
  const renew = money(String(p.renewal_cost));
  const total = reg + renew * (spec.years - 1);
  if (total > money(spec.total)) return `${spec.name} now costs ${show(total)} ${spec.currency}, more than the ${spec.total} approved`;
  return null;
}

async function call(f: typeof fetch, r: Registrar, method: string, path: string, body?: unknown) {
  const res = await f(`${r.api}/accounts/${r.accountId}/registrar${path}`, {
    method,
    headers: { authorization: `Bearer ${r.token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(30_000)
  });
  let data: any = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  const message = (data?.errors ?? []).map((e: any) => e?.message ?? e?.code).filter(Boolean).join("; ");
  return { status: res.status, ok: res.ok && data?.success !== false, data, message };
}

/** POST /registrar/domain-check for one name. */
export async function checkDomain(f: typeof fetch, r: Registrar, name: string): Promise<DomainCheck | undefined> {
  const res = await call(f, r, "POST", "/domain-check", { domains: [name] });
  if (!res.ok) throw new Error(`domain check failed: HTTP ${res.status}${res.message ? ` ${res.message}` : ""}`);
  return (res.data?.result?.domains ?? []).find((d: DomainCheck) => String(d?.name).toLowerCase() === name);
}

export interface DomainOutcome { state: DomainState; message: string | null }

// A workflow status (the create answer, or GET .../registration-status) as one of ours.
export function outcomeOf(result: any): DomainOutcome {
  const state = String(result?.state ?? "");
  if (state === "succeeded") {
    const expires = result?.context?.registration?.expires_at;
    return { state: "registered", message: expires ? `expires ${expires}` : null };
  }
  if (state === "failed") return { state: "failed", message: [result?.error?.code, result?.error?.message].filter(Boolean).join(": ") || "registration failed" };
  if (state === "action_required") {
    const action = result?.context?.action;
    return { state: "action_required", message: typeof action === "string" ? action : JSON.stringify(action ?? "see the Cloudflare dashboard").slice(0, 300) };
  }
  return { state: "registering", message: state || null };
}

/** POST /registrar/registrations: charges the card. Call it once per approved request, never again. */
export async function registerDomain(f: typeof fetch, r: Registrar, spec: DomainSpec): Promise<DomainOutcome> {
  let res;
  try {
    res = await call(f, r, "POST", "/registrations", { domain_name: spec.name, years: spec.years, auto_renew: spec.autoRenew, privacy_mode: spec.privacy });
  } catch (err) {
    // Sent, maybe received: only polling can tell.
    return { state: "registering", message: `no answer (${(err as Error).message.slice(0, 120)}); checking the status` };
  }
  if (res.status >= 500) return { state: "registering", message: `HTTP ${res.status}; checking the status` };
  if (!res.ok) return { state: "failed", message: `HTTP ${res.status}${res.message ? ` ${res.message}` : ""}`.slice(0, 300) };
  return outcomeOf(res.data?.result);
}

/** GET .../registration-status. `missing` when Cloudflare knows no registration of that name. */
export async function registrationStatus(f: typeof fetch, r: Registrar, name: string): Promise<DomainOutcome | "missing"> {
  const res = await call(f, r, "GET", `/registrations/${encodeURIComponent(name)}/registration-status`);
  if (res.status === 404) return "missing";
  if (!res.ok) throw new Error(`status check failed: HTTP ${res.status}${res.message ? ` ${res.message}` : ""}`);
  return outcomeOf(res.data?.result);
}
