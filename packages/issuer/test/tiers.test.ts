import { describe, expect, test } from "bun:test";
import { capabilityInfo, manifestHash, profileManifest } from "../src/manifest";
import { noticeMessage } from "../src/notify";

const BASE = { tokenHours: 12, renewDays: 7, read: { keys: {} }, cloudflare: [] };
const ASC = { mode: "standing", description: "App Store Connect API", jwt: { audiences: ["gw.shipkey.dev"] } };
const withCap = (cap: Record<string, unknown>) => ({ ...BASE, capabilities: { "asc.read": cap } });

describe("capability effect, worst case and tier", () => {
  test("they are read from the manifest; an unset tier is red", () => {
    expect(capabilityInfo(withCap(ASC), "asc.read")).toMatchObject({ effect: "", worst: "", tier: "red" });
    const info = capabilityInfo(withCap({ ...ASC, effect: "reads App Store sales", worst: "sales figures leak", tier: "green" }), "asc.read");
    expect(info).toMatchObject({ effect: "reads App Store sales", worst: "sales figures leak", tier: "green" });
  });

  test("a wrong tier or a non-text effect is refused", () => {
    expect(() => capabilityInfo(withCap({ ...ASC, tier: "blue" }), "asc.read")).toThrow(/tier/);
    expect(() => capabilityInfo(withCap({ ...ASC, effect: 3 }), "asc.read")).toThrow(/effect/);
  });

  test("they are not part of the hash: rewording what is shown asks nobody again", async () => {
    const hash = async (cap: Record<string, unknown>) => manifestHash(profileManifest(withCap(cap), "cap:asc.read"), "cap:asc.read");
    const plain = await hash(ASC);
    expect(await hash({ ...ASC, effect: "reads App Store sales", worst: "leak", tier: "yellow" })).toBe(plain);
    expect(await hash({ ...ASC, jwt: { audiences: ["other.example"] } })).not.toBe(plain);
  });
});

describe("a capability notice leads with what approving does", () => {
  const NOTICE = { id: "g1", code: "ABCD-EFGH", env: "chekusu Inc", note: "", requestedFrom: "1.2.3.4",
    reason: "its grant cannot be renewed without a new approval", why: "to submit In-App Events" };
  const CAP = { capability: "asc.write", effect: "creates and submits App Store events", worst: "a wrong event goes to review", tier: "red" as const };

  test("the subject and the first lines say the effect, the worst case and the tier, before the agent's reason", () => {
    const zh = noticeMessage({ ...NOTICE, ...CAP }, "https://keys.example/approve", "zh");
    expect(zh.subject).toBe("[红] creates and submits App Store events（chekusu Inc）");
    expect(zh.text.indexOf("批了会怎样：creates and submits App Store events")).toBeGreaterThan(-1);
    expect(zh.text.indexOf("最坏情况：a wrong event goes to review")).toBeLessThan(zh.text.indexOf("申请理由"));
    const en = noticeMessage({ ...NOTICE, ...CAP, tier: "green" }, null, "en");
    expect(en.subject).toBe("[green] creates and submits App Store events (chekusu Inc)");
    expect(en.text).toContain("If you approve: creates and submits App Store events.");
  });

  test("a capability without an effect, and a plain grant, keep the old subject", () => {
    expect(noticeMessage({ ...NOTICE, capability: "asc.write" }, null, "zh").subject).toBe("授权申请：chekusu Inc");
    expect(noticeMessage(NOTICE, null, "en").subject).toBe("Grant request from chekusu Inc");
  });
});
