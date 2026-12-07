// The brand-email part of a plan: the product's account mail (sign-in codes, new-device notices) carries its own name,
// colour and logo. By default it goes out from the mail sender's shared address. After the owner's approval the provisioner
//   1. only with "sending": true, onboards the domain for Cloudflare Email Sending (POST /zones/<zone>/email/sending/subdomains)
//      and adds the DNS records Cloudflare asks for (SPF, DKIM, the cf-bounce MX, DMARC), with CLOUDFLARE_EMAIL_TOKEN, so mail
//      comes from no-reply@<domain>;
//   2. signs the list of every approved brand with this provisioner's key and writes it into BRAND_STORE (a KV namespace
//      the mail sender reads; it checks the signature with this provisioner's public key, as the gateway does for pools).
// Each step looks first and only adds what is missing; what waits is tried again by the cron.

import { b64urlEncode, type SigningKey } from "../../issuer/src/crypto";

export class EmailSpecError extends Error {}

export interface EmailSpec {
  id: string;            // the brand id: the request's product
  domain: string;        // the product's domain
  sending: boolean;      // also send from no-reply@<domain> (onboards it for Cloudflare Email Sending); default: the shared address
  name: string;          // the name in the sender and the mail
  accent: string;        // #rrggbb, the brand colour of each mail
  url: string | null;    // the product's site
  iconUrl: string;       // the logo: a 128 px PNG on the product's site, shown at the top of each mail
  clientIds: string[];   // OAuth client ids the product signs in with, to recognise it
  domains: string[];     // callback hosts that mean this product (the domain and its subdomains)
}

export interface BrandStoreWriter {
  put(key: string, value: string): Promise<void>;
}

export interface EmailCloudflare {
  api: string;
  token: string;
}

export interface EmailSteps {
  sending?: string;      // added | present | waiting | error: …
  dns?: string;          // added | present | waiting | error: …
  brand?: string;        // added | present | waiting | error: …
  [k: string]: string | undefined;
}

// What a brand may be called and where it may send from. The mail sender has its own copy of these rules, and keeps
// its own brands (and their domains) for itself.
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const CLIENT_ID = /^[A-Za-z0-9_-]{4,64}$/;
export const BRAND_SIGNING_CONTEXT = "shipkey-brands:v1.";

function httpsUrl(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  let url: URL;
  try { url = new URL(String(value)); } catch { throw new EmailSpecError(`email.${field}: an https URL`); }
  if (url.protocol !== "https:" || url.username || url.password || url.toString().length > 500) throw new EmailSpecError(`email.${field}: an https URL`);
  return url.toString();
}

// The email block of a request, normalized; null when there is none.
export function parseEmailSpec(raw: unknown, product: string, opts: { blockedDomains?: string[] } = {}): EmailSpec | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new EmailSpecError("email: an object {domain, name, …}");
  const r = raw as Record<string, unknown>;
  const domain = String(r.domain ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!HOST.test(domain)) throw new EmailSpecError("email.domain: the domain mail is sent from, e.g. acme.app");
  const name = String(r.name ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim();
  if (!name || name.length > 40) throw new EmailSpecError("email.name: the product's name, at most 40 characters");
  const accent = String(r.accent ?? "");
  if (!COLOR.test(accent)) throw new EmailSpecError("email.accent: the brand colour, like #2563EB");
  if (r.sending !== undefined && typeof r.sending !== "boolean") throw new EmailSpecError("email.sending: true or false");
  const iconUrl = httpsUrl(r.iconUrl, "iconUrl");
  if (!iconUrl) throw new EmailSpecError("email.iconUrl: the logo, an https URL of a 128 px PNG on the product's site");
  const domains = [...new Set((Array.isArray(r.domains) ? r.domains : [domain]).map((d) => String(d).trim().toLowerCase()))].sort();
  if (!domains.length || domains.length > 5 || domains.some((d) => !HOST.test(d))) throw new EmailSpecError("email.domains: up to 5 domains");
  const clientIds = [...new Set((Array.isArray(r.clientIds) ? r.clientIds : []).map(String))].sort();
  if (clientIds.length > 5 || clientIds.some((c) => !CLIENT_ID.test(c))) throw new EmailSpecError("email.clientIds: up to 5 OAuth client ids");
  const blocked = (opts.blockedDomains ?? []).map((d) => d.toLowerCase());
  const isBlocked = (d: string) => blocked.some((b) => d === b || d.endsWith(`.${b}`));
  if ([domain, ...domains].some(isBlocked)) throw new EmailSpecError("email: that domain is not offered for product mail");
  return { id: product, domain, sending: r.sending === true, name, accent, url: httpsUrl(r.url, "url"), iconUrl, clientIds, domains };
}

// The form the plan hash covers.
export const emailCanonical = (s: EmailSpec) =>
  JSON.stringify({ id: s.id, domain: s.domain, ...(s.sending ? { sending: true } : {}), name: s.name, accent: s.accent, url: s.url, iconUrl: s.iconUrl, clientIds: s.clientIds, domains: s.domains });

// What the mail sender reads: one entry per brand.
export const brandEntry = (s: EmailSpec) => ({
  id: s.id, name: s.name, ...(s.sending ? { mailDomain: s.domain } : {}), domains: s.domains, clientIds: s.clientIds,
  accent: s.accent, ...(s.url ? { url: s.url } : {}), iconUrl: s.iconUrl
});

// {"doc": base64url(JSON {v, at, brands}), "sig": Ed25519 over "shipkey-brands:v1." + doc}: the pools' envelope.
export async function signBrands(key: SigningKey, brands: unknown[], at: number): Promise<string> {
  const enc = new TextEncoder();
  const doc = b64urlEncode(enc.encode(JSON.stringify({ v: 1, at, brands })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key.privateKey, enc.encode(`${BRAND_SIGNING_CONTEXT}${doc}`)));
  return JSON.stringify({ doc, sig: b64urlEncode(sig) });
}

// ---- Cloudflare Email Sending -----------------------------------------------------------------------------------

async function cf(f: typeof fetch, c: EmailCloudflare, method: string, path: string, body?: unknown): Promise<any> {
  const res = await f(`${c.api}${path}`, {
    method,
    headers: { authorization: `Bearer ${c.token}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000)
  });
  let data: any = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok || data?.success === false) {
    const message = (data?.errors ?? []).map((e: any) => e?.message).filter(Boolean).join("; ");
    throw new Error(`${method} ${path.replace(/\/zones\/[^/]+/, "/zones/…")}: HTTP ${res.status}${message ? ` ${message}` : ""}`);
  }
  return data?.result;
}

// The zone a domain belongs to: the longest zone name the token can see that the domain ends with.
async function zoneOf(f: typeof fetch, c: EmailCloudflare, domain: string): Promise<{ id: string; name: string } | null> {
  const labels = domain.split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    const name = labels.slice(i).join(".");
    const zones = await cf(f, c, "GET", `/zones?name=${encodeURIComponent(name)}`);
    if (Array.isArray(zones) && zones[0]?.id) return { id: zones[0].id, name };
  }
  return null;
}

const sameRecord = (a: any, b: any) =>
  String(a.type).toUpperCase() === String(b.type).toUpperCase() &&
  String(a.name).toLowerCase().replace(/\.$/, "") === String(b.name).toLowerCase().replace(/\.$/, "") &&
  String(a.content).replace(/^"|"$/g, "").toLowerCase().replace(/\.$/, "") === String(b.content).replace(/^"|"$/g, "").toLowerCase().replace(/\.$/, "");

// SPF and DMARC are one record per name: a second one breaks both, so an existing one is kept as it is.
const kindOf = (r: any) => {
  const text = String(r.content ?? "").replace(/^"|"$/g, "").trim().toLowerCase();
  return String(r.type).toUpperCase() === "TXT" ? (text.startsWith("v=spf1") ? "spf" : text.startsWith("v=dmarc1") ? "dmarc" : null) : null;
};
const sameName = (a: any, b: any) => String(a.name).toLowerCase().replace(/\.$/, "") === String(b.name).toLowerCase().replace(/\.$/, "");

// Onboards the domain for sending and adds the DNS records Cloudflare lists for it. Never removes or changes a record.
export async function ensureSending(f: typeof fetch, c: EmailCloudflare | null, domain: string): Promise<Pick<EmailSteps, "sending" | "dns">> {
  if (!c) return { sending: "error: no CLOUDFLARE_EMAIL_TOKEN (Email Sending Edit, DNS Edit, Zone Read)", dns: "waiting" };
  const zone = await zoneOf(f, c, domain);
  if (!zone) return { sending: `error: ${domain} is not a zone in this Cloudflare account`, dns: "waiting" };
  const listed = await cf(f, c, "GET", `/zones/${zone.id}/email/sending/subdomains`);
  let sub = (Array.isArray(listed) ? listed : []).find((s: any) => String(s?.name).toLowerCase() === domain);
  const sending = sub ? "present" : "added";
  if (!sub) sub = await cf(f, c, "POST", `/zones/${zone.id}/email/sending/subdomains`, { name: domain });
  const tag = sub?.tag ?? sub?.id;
  if (!tag) return { sending, dns: "error: Cloudflare named no sending domain id" };
  const wanted = await cf(f, c, "GET", `/zones/${zone.id}/email/sending/subdomains/${encodeURIComponent(tag)}/dns`);
  const records: any[] = Array.isArray(wanted) ? wanted : [];
  const existing: any[] = (await cf(f, c, "GET", `/zones/${zone.id}/dns_records?per_page=500`)) ?? [];
  let added = 0;
  for (const r of records) {
    if (!r?.type || !r?.name || !r?.content || existing.some((e) => sameRecord(e, r))) continue;
    const kind = kindOf(r);
    if (kind && existing.some((e) => sameName(e, r) && kindOf(e) === kind)) continue;
    await cf(f, c, "POST", `/zones/${zone.id}/dns_records`, {
      type: r.type, name: r.name, content: r.content, ttl: r.ttl ?? 1, ...(r.priority !== undefined ? { priority: r.priority } : {})
    });
    added++;
  }
  return { sending, dns: added ? "added" : "present" };
}
