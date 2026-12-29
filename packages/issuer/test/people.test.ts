// Several people at one issuer: members answer for their own environments, owners for the rest (src/people.ts).
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { b64urlEncode, sha256b64 } from "../src/crypto";
import { deviceId } from "../src/devices";
import worker, { type Env, issuerFor } from "../src/index";
import { parseApprovers } from "../src/webauthn";
import { vaultFor } from "../../provisioner/src/index";
import { ed25519Pkcs8, type Passkey, passkey, rawToDer, sqliteD1 } from "./helpers";

const cap = (tier: string, mode = "standing") => ({ mode, tier, effect: `${tier} thing`, gateway: { providers: [tier] } });
const MANIFEST = {
  tokenHours: 12, renewDays: 7, gateway: { providers: ["openai"] },
  profiles: { member: { tokenHours: 12, renewDays: 7, gateway: { providers: ["openai"] } } },
  capabilities: { "read.it": cap("green"), "write.it": cap("yellow"), "send.it": cap("red"), "pay.it": cap("red", "once") }
};

let signing: { pem: string; x: string };
let ann: Passkey, ben: Passkey, ben2: Passkey, cat: Passkey;
let db: ReturnType<typeof sqliteD1>;
let people: unknown[];
let mails: any[];
const realFetch = globalThis.fetch;

const entry = (key: Passkey, name: string, person: string, role?: string) => ({ id: key.id, publicKey: key.publicKey, name, person, ...(role ? { role } : {}) });

beforeAll(async () => {
  signing = await ed25519Pkcs8();
  [ann, ben, ben2, cat] = await Promise.all([1, 2, 3, 4].map(() => passkey("ES256", "keys.test", "https://keys.test")));
});
beforeEach(() => {
  db = sqliteD1();
  mails = [];
  people = [entry(ann, "Ann", "ann"), entry(ben, "Ben", "ben", "member"), entry(ben2, "Ben 2", "ben", "member"), entry(cat, "Cat", "cat", "member")];
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(url).endsWith("/email/sending/send")) mails.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ success: true, result: {} }));
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

const env = (): Env => ({
  DB: db, GRANT_MANIFEST: MANIFEST, APPROVERS: people, MEMBER_PROFILES: ["member"], RP_ID: "keys.test", ISSUER_URL: "https://keys.test",
  GRANT_SIGNING_KEY: signing.pem, CLOUDFLARE_ACCOUNT_ID: "acc", NOTIFY_TO: "ann@example.com", NOTIFY_FROM: "keys@example.com", NOTIFY_EMAIL_TOKEN: "t"
});
async function post(path: string, body: unknown = {}, headers: Record<string, string> = {}, method = "POST") {
  const res = await worker.fetch(new Request(`https://keys.test${path}`, { method, headers: { "cf-connecting-ip": "203.0.113.7", ...headers }, body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body) }), env());
  return { status: res.status, data: (await res.json()) as any };
}
async function decide(key: Passkey, action: string, grant: { id: string; code: string }, capabilities?: string[]) {
  const options = await post(`/grants/${grant.id}/${action}/options`, { code: grant.code, capabilities });
  if (options.status !== 200) return options;
  return post(`/grants/${grant.id}/${action}`, { code: grant.code, capabilities, credential: await key.sign(options.data.publicKey.challenge) });
}
const collect = (g: { id: string; claim: string }) => post(`/grants/${g.id}`, undefined, { "x-grant-claim": g.claim }, "GET");
// An environment of Ben's, made with the member profile and his own approval.
async function environment(key: Passkey, name: string) {
  const asked = await post("/grants", { env: name, profile: "member" });
  expect(asked.status).toBe(201);
  const approved = await decide(key, "approve", asked.data);
  expect(approved.status).toBe(200);
  const got = await collect(asked.data);
  expect(got.data.status).toBe("issued");
  mails.length = 0;   // the owners are alerted to a new environment, whoever approved it
  return { env: name, key: approved.data.envKeyValue as string, id: asked.data.id as string };
}
const ask = async (e: { key: string; env: string }, body: Record<string, unknown>) => (await post("/grants", { env: e.env, ...body }, { "x-cloud-env-key": e.key })).data;
async function phone(key: Passkey) {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));
  const id = await deviceId(publicKey);
  const options = await post("/devices/pair/options", { publicKey, name: "phone" });
  expect((await post("/devices/pair", { publicKey, name: "phone", credential: await key.sign(options.data.publicKey.challenge) })).status).toBe(200);
  const headers = async (path: string) => {
    const time = String(Date.now());
    const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(`shipkey-app:v1\nPOST\n${path}\n${time}\n${await sha256b64("{}")}`)));
    return { "x-shipkey-device": id, "x-shipkey-time": time, "x-shipkey-signature": b64urlEncode(rawToDer(raw)) };
  };
  return { id, headers, inbox: async () => post("/app/inbox", "{}", await headers("/app/inbox")) };
}

describe("the list of people", () => {
  test("a misspelt role, a member without a name, a person who is both, and a list without an owner are refused", () => {
    const e = (over: object) => ({ id: "a", publicKey: "k", ...over });
    expect(() => parseApprovers([e({ role: "membr", person: "x" })])).toThrow("role");
    expect(() => parseApprovers([e({}), e({ id: "b", role: "member" })])).toThrow("needs a person");
    expect(() => parseApprovers([e({ person: "x" }), e({ id: "b", person: "x", role: "member" })])).toThrow("both");
    expect(() => parseApprovers([e({}), e({ person: "x", role: "member" })])).toThrow("both");
    expect(() => parseApprovers([e({ person: "x", role: "member" })])).toThrow("needs an owner");
    expect(parseApprovers([e({ name: "owner" })])).toEqual([{ id: "a", name: "owner", publicKey: "k" }]);
  });
});

describe("a member's own environment", () => {
  test("green and yellow are theirs to approve, with any of their passkeys, and no owner is mailed", async () => {
    const box = await environment(ben, "ben-box");
    for (const name of ["read.it", "write.it"]) {
      const asked = await ask(box, { capability: name });
      expect(asked.approval).toMatchObject({ person: "ben", needs: "member", confirmedBy: null });
      expect((await decide(ben2, "approve", asked)).data.status).toBe("approved");
    }
    expect(mails).toEqual([]);
  });

  test("red: approving is refused, confirming tells the owner and gives nothing, then the owner approves", async () => {
    const box = await environment(ben, "ben-box");
    const asked = await ask(box, { capability: "send.it", why: "a newsletter" });
    expect(await decide(ben, "approve", asked)).toMatchObject({ status: 403, data: { error: "needs_owner" } });
    expect(mails).toEqual([]);
    const confirmed = await decide(ben, "confirm", asked);
    expect(confirmed.data).toMatchObject({ status: "pending", approval: { person: "ben", needs: "owner", confirmedBy: "passkey:Ben" } });
    expect(mails).toHaveLength(1);
    expect((await collect(asked)).data.status).toBe("pending");
    expect((await decide(ben, "approve", asked)).data.error).toBe("needs_owner");
    // What was confirmed is what the owner reads.
    expect((await post(`/grants/${asked.id}/why`, { why: "something else" }, { "x-grant-claim": asked.claim })).data.error).toBe("already_confirmed");
    expect((await decide(ann, "approve", asked)).data).toMatchObject({ status: "approved", approvedBy: "passkey:Ann" });
  });

  test("an owner need not wait for the confirmation, and has nothing to confirm", async () => {
    const box = await environment(ben, "ben-box");
    const asked = await ask(box, { capability: "pay.it" });
    expect((await decide(ann, "confirm", asked)).data.error).toBe("confirm_not_needed");
    expect((await decide(ann, "approve", asked)).data.status).toBe("approved");
  });

  test("a declared spend makes a yellow capability an owner's", async () => {
    const box = await environment(ben, "ben-box");
    const asked = await ask(box, { capability: "write.it", spend: { limitUsd: 5, services: ["meta"] } });
    expect((await decide(ben, "approve", asked)).data.error).toBe("needs_owner");
  });

  test("a declared spend is not answered by the member's earlier approval of the same capability", async () => {
    const box = await environment(ben, "ben-box");
    const first = await ask(box, { capability: "write.it" });
    expect((await decide(ben, "approve", first)).data.status).toBe("approved");
    const token = (await collect(first)).data.token;
    expect(typeof token).toBe("string");
    expect((await ask(box, { capability: "write.it" })).status).toBe("approved");
    const spend = { limitUsd: 5, services: ["meta"] };
    const asked = await ask(box, { capability: "write.it", spend });
    expect(asked).toMatchObject({ status: "pending", spend: { limitUsd: 5 }, approval: { needs: "owner" } });
    const renewal = (await post("/grants", { env: box.env, capability: "write.it", spend }, { "x-cloud-grant-token": token })).data;
    expect(renewal.status).toBe("pending");
    expect((await decide(ann, "approve", asked)).data.status).toBe("approved");
  });

  test("a reason that arrives while the member confirms does not replace the one confirmed", async () => {
    const box = await environment(ben, "ben-box");
    for (const why of ["a newsletter", undefined]) {
      const asked = await ask(box, { capability: "send.it", why });
      const issuer = (await issuerFor(env())) as any;
      const read = issuer.row.bind(issuer);
      let raced = false;
      issuer.row = async (id: string) => {
        const row = await read(id);
        if (!raced) { raced = true; expect((await decide(ben, "confirm", asked)).status).toBe(200); }
        return row;
      };
      await expect(issuer.explain(asked.id, asked.claim, { why: "something else" })).rejects.toThrow("already confirmed");
      expect(db.sqlite.query("SELECT why FROM grants WHERE id = ?").get(asked.id)).toEqual({ why: why ?? null });
    }
  });

  test("a red capability ticked on their own grant needs an owner, who starts from what was ticked", async () => {
    const asked = (await post("/grants", { env: "ben-box", profile: "member" })).data;
    expect((await decide(ben, "approve", asked, ["read.it", "send.it"])).data.error).toBe("needs_owner");
    expect((await decide(ben, "confirm", asked, ["read.it"])).data.error).toBe("confirm_not_needed");
    expect((await decide(ben, "confirm", asked, ["read.it", "send.it"])).status).toBe(200);
    const found = (await post("/approvals/find", { code: asked.code })).data;
    expect(found.choices.filter((c: any) => c.checked).map((c: any) => c.name)).toEqual(["read.it", "send.it"]);
    expect((await decide(ann, "approve", asked, ["read.it", "send.it"])).status).toBe(200);
    // The environment is Ben's, though an owner approved it.
    expect(db.sqlite.query("SELECT person FROM env_owners WHERE env = 'ben-box'").get()).toEqual({ person: "ben" });
  });

  test("a profile not opened to members needs an owner; a confirmed one waits a day, not half an hour", async () => {
    const asked = (await post("/grants", { env: "ben-box" })).data;
    expect((await decide(ben, "approve", asked)).data.error).toBe("needs_owner");
    expect((await decide(ben, "confirm", asked)).status).toBe(200);
    db.sqlite.query("UPDATE grants SET created_at = created_at - 7200000 WHERE id = ?").run(asked.id);
    expect((await decide(ann, "approve", asked)).status).toBe(200);
  });

  test("the enrolment code a member makes binds the environment to them before anything is signed", async () => {
    const options = await post("/admin/enroll/options", {});
    const { data } = await post("/admin/enroll", { credential: await ben.sign(options.data.publicKey.challenge) });
    const asked = (await post("/grants", { env: "ben-box", profile: "member" }, { "x-cloud-enroll-code": data.code })).data;
    expect(asked.approval.person).toBe("ben");
    expect((await decide(cat, "approve", asked)).data.error).toBe("not_yours");
    expect((await decide(ben, "approve", asked)).status).toBe(200);
  });
});

test("a grant that declares a spend is an owner's too: not renewed by the key, nor approved along with another", async () => {
  const box = await environment(ben, "ben-box");
  const spend = { limitUsd: 5, services: ["meta"] };
  expect((await ask(box, { profile: "member" })).status).toBe("approved");
  const asked = await ask(box, { profile: "member", spend });
  expect(asked).toMatchObject({ status: "pending", approval: { needs: "owner" } });
  expect((await decide(ben, "approve", asked)).data.error).toBe("needs_owner");
  // Another container of the environment asks for the same, without spending; its approval does not cover this one.
  db.sqlite.query("UPDATE env_keys SET renew_until = 0").run();
  const plain = await ask(box, { profile: "member" });
  const plain2 = await ask(box, { profile: "member" });
  expect((await decide(ben, "approve", plain)).data.status).toBe("approved");
  expect((await collect(plain2)).data.status).toBe("issued");
  expect((await collect(asked)).data.status).toBe("pending");
  expect((await decide(ann, "approve", asked)).data.status).toBe("approved");
});

describe("somebody else's environment", () => {
  test("a member can neither approve, confirm, reject nor revoke it, nor see it listed", async () => {
    const box = await environment(ben, "ben-box");
    const asked = await ask(box, { capability: "read.it" });
    const red = await ask(box, { capability: "send.it" });
    expect((await decide(cat, "approve", asked)).data.error).toBe("not_yours");
    expect((await decide(cat, "confirm", red)).data.error).toBe("not_yours");
    expect((await decide(cat, "reject", asked)).data.error).toBe("not_yours");
    expect((await decide(cat, "revoke", box as any)).data.error).toBe("not_yours");
    const list = async (key: Passkey) => {
      const options = await post("/admin/list/options");
      return (await post("/admin/list", { credential: await key.sign(options.data.publicKey.challenge) })).data.grants.length;
    };
    expect([await list(cat), await list(ben), await list(ann)]).toEqual([0, 3, 3]);
    expect((await decide(ben, "revoke", box as any)).status).toBe(200);
  });

  test("an owner's environments, and those from before there were members, are the owners'", async () => {
    const asked = (await post("/grants", { env: "old-box", profile: "member" })).data;
    const key = (await decide(ann, "approve", asked)).data.envKeyValue;
    db.sqlite.query("DELETE FROM env_owners").run();
    const next = await ask({ env: "old-box", key }, { capability: "read.it" });
    expect((await decide(ben, "approve", next)).data.error).toBe("not_yours");
    expect((await decide(ann, "approve", next)).status).toBe(200);
  });

  test("turning a stranger's request away takes its check code", async () => {
    const asked = (await post("/grants", { env: "unknown", profile: "member" })).data;
    expect((await decide(ben, "reject", { id: asked.id, code: "" })).data.error).toBe("check_code_mismatch");
    expect((await decide(ben, "reject", asked)).data.status).toBe("rejected");
  });
});

describe("phones", () => {
  test("a member's lists their own; an owner's leaves out what its member has not confirmed", async () => {
    const [a, b, c] = [await phone(ann), await phone(ben), await phone(cat)];
    const box = await environment(ben, "ben-box");
    const asked = await ask(box, { capability: "send.it" });
    db.sqlite.query("INSERT INTO ci_approvals (id, rule, rule_hash, repository, ref, sha, workflow, status, created_at, expires_at) VALUES ('ca-1', 'd', 'h', 'e/a', 'r', 's', 'w', 'pending', ?, ?)").run(Date.now(), Date.now() + 60_000);
    const seen = async () => Promise.all([a, b, c].map(async (p) => (await p.inbox()).data.grants.map((g: any) => g.id)));
    expect(await seen()).toEqual([[], [asked.id], []]);
    await decide(ben, "confirm", asked);
    expect(await seen()).toEqual([[asked.id], [asked.id], []]);
    const [own, mem] = [(await a.inbox()).data, (await b.inbox()).data];
    expect(own).toMatchObject({ role: "owner", person: "ann", grants: [{ person: "ben", confirmedBy: "passkey:Ben" }] });
    expect([own.deploys.length, own.devices.length, mem.role, mem.deploys.length, mem.devices.length]).toEqual([1, 3, "member", 0, 1]);
    const options = await post(`/devices/${c.id}/remove/options`);
    expect((await post(`/devices/${c.id}/remove`, { credential: await ben.sign(options.data.publicKey.challenge) })).data.error).toBe("not_yours");
  });

  test("a member's hears how their requests ended, and only theirs", async () => {
    const [a, b, c] = [await phone(ann), await phone(ben), await phone(cat)];
    const box = await environment(ben, "ben-box");
    const [yes, no, late] = [await ask(box, { capability: "send.it", why: "a newsletter" }), await ask(box, { capability: "pay.it" }), await ask(box, { capability: "write.it" })];
    await decide(ben, "confirm", yes);
    await decide(ann, "approve", yes);
    await decide(ann, "reject", no);
    db.sqlite.query("UPDATE grants SET created_at = created_at - 90000000 WHERE id = ?").run(late.id);
    await ask(box, { profile: "member" });   // renews by itself (nothing was decided), and lapses what waited too long
    const decided = (await b.inbox()).data.decided;
    const of = (id: string) => decided.find((item: any) => item.id === id);
    expect(decided).toHaveLength(4);
    expect(of(yes.id)).toMatchObject({ env: "ben-box", why: "a newsletter", outcome: "approved", decidedBy: "passkey:Ann", confirmedBy: "passkey:Ben", capability: { name: "send.it", tier: "red", effect: "red thing" } });
    expect(of(no.id)).toMatchObject({ outcome: "rejected", decidedBy: "passkey:Ann", confirmedBy: null });
    expect(of(late.id)).toMatchObject({ outcome: "lapsed", decidedBy: "timeout" });
    expect(of(box.id)).toMatchObject({ outcome: "approved", decidedBy: "passkey:Ben", capability: null });
    expect(JSON.stringify(decided)).not.toContain(yes.code);
    expect((await c.inbox()).data.decided).toEqual([]);
    expect((await a.inbox()).data.decided).toBeUndefined();
  });

  test("the provisioner answers an owner's phone and not a member's", async () => {
    const [a, b] = [await phone(ann), await phone(ben)];
    const vault = vaultFor({ DB: db, ISSUER_DB: db, APPROVERS: people, RP_ID: "keys.test" } as any);
    const request = async (p: typeof a) => new Request("https://keys.test/provision/app/vault", { method: "POST", headers: await p.headers("/provision/app/vault"), body: "{}" });
    await vault.authenticateDevice(await request(a), "{}");
    await expect(vault.authenticateDevice(await request(b), "{}")).rejects.toThrow("paired device");
  });
});

test("deploys are the owners': a member's passkey is not even asked for", async () => {
  const { deploysFor } = await import("../src/index");
  db.sqlite.query("INSERT INTO ci_approvals (id, rule, rule_hash, repository, ref, sha, workflow, status, created_at, expires_at) VALUES ('ca-000000000000000000000001', 'd', 'h', 'e/a', 'r', 's', 'w', 'pending', ?, ?)").run(Date.now(), Date.now() + 60_000);
  const deploys = await deploysFor(env(), []);
  const options = await deploys.actionOptions("ca-000000000000000000000001", "reject");
  expect(options.publicKey.allowCredentials.map((c) => c.id)).toEqual([ann.id]);
  await expect(deploys.act("ca-000000000000000000000001", "reject", { credential: await ben.sign(options.publicKey.challenge) } as any)).rejects.toThrow("not an approver");
});

test("somebody taken off the list: their phone and passkey stop, nothing renews, and the schedule revokes", async () => {
  const box = await environment(ben, "ben-box");
  const p = await phone(ben);
  expect((await ask(box, { profile: "member" })).status).toBe("approved");   // a new container renews by itself
  people = people.filter((item: any) => item.person !== "ben");
  expect((await p.inbox()).status).toBe(401);
  const asked = await ask(box, { profile: "member" });
  expect(asked.status).toBe("pending");
  expect((await decide(ben, "approve", asked)).status).toBe(401);
  expect(await (await issuerFor(env())).revokeGone()).toEqual(["ben-box"]);
  expect(db.sqlite.query("SELECT COUNT(*) AS n FROM grants WHERE status IN ('pending', 'approved', 'issued')").get()).toEqual({ n: 0 });
  expect(db.sqlite.query("SELECT COUNT(*) AS n FROM env_owners").get()).toEqual({ n: 0 });
  people = [];
  expect(await (await issuerFor(env())).revokeGone()).toEqual([]);
});

test("one owner and nobody else: nothing says there are people", async () => {
  people = [{ id: ann.id, publicKey: ann.publicKey, name: "owner" }];
  const asked = (await post("/grants", { env: "box" })).data;
  expect(asked.approval).toBeUndefined();
  expect((await decide(ann, "approve", asked, ["send.it"])).status).toBe(200);
  const inbox = (await (await phone(ann)).inbox()).data;
  expect("role" in inbox || "person" in inbox).toBe(false);
});
