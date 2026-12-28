import { describe, expect, test } from "bun:test";
import { mailHtml, mailText } from "../src/brand";
import { cloudflareItem, providerItem } from "../src/permissions";

describe("mail tiles", () => {
  test("Workers permissions name their part, so two tiles never read the same", () => {
    expect(cloudflareItem("Workers Routes Write")).toEqual({ icon: "cf.workers", label: "Workers", sub: "Routes", write: true });
    expect(cloudflareItem("Individual Workers Editor")).toEqual({ icon: "cf.workers", label: "Workers", sub: "Script", write: true });
    expect(cloudflareItem("D1 Write")).toEqual({ icon: "database", label: "D1", write: true });
  });

  test("TrustedRouter has its name on the tile", () => {
    expect(providerItem("trustedrouter")).toEqual({ icon: "sparkles", label: "TrustedRouter" });
  });

  test("names with dots are not turned into links; web addresses stay whole", () => {
    const html = mailHtml({ preheader: "p", eyebrow: "e", title: "t", intro: "i", footer: "f",
      who: { avatar: "package", name: "chekusu/cloud.sandbank.dev" },
      rows: [["Repository", "chekusu/cloud.sandbank.dev"], ["Link", "https://github.com/chekusu/cloud.sandbank.dev/commit/1"]] });
    expect(html).toContain("cloud.&#8288;sandbank.&#8288;dev");
    expect(html).toContain(">https://github.com/chekusu/cloud.sandbank.dev/commit/1<");
    expect(html).toContain("shipkey-tile.png");
    expect(html).not.toContain("shipkey-lockup-white.png");
  });

  test("the text twin names a part next to its product", () => {
    const text = mailText({ preheader: "p", eyebrow: "e", title: "t", intro: "i", footer: "f", rows: [],
      items: [{ icon: "cf.workers", label: "Workers", sub: "Routes", write: true }, { icon: "key", label: "STRIPE", sub: "STRIPE_SECRET_KEY" }] });
    expect(text).toContain("Workers Routes (write), STRIPE_SECRET_KEY");
  });
});
