// Approval links, read the way the app reads them. The cases are the app's own (shipkey-ios,
// Kit/Tests/ShipkeyKitTests/ApprovalLinkTests.swift): a link the plugin prints must be one the app opens.
import { describe, expect, test } from "bun:test";
import { baseUrl, checkCode, findLink, linkFor, parseArgs, parseLink } from "../skills/shipkey/shipkey-agent.mjs";

describe("approval links", () => {
  test("a grant link at the root", () => {
    const link = parseLink("https://issuer.example.com/#abcd-1234")!;
    expect(link).toMatchObject({ kind: "grant", value: "ABCD-1234", api: "https://issuer.example.com", host: "issuer.example.com" });
    expect(link.url).toBe("https://issuer.example.com/#ABCD-1234");
  });

  test("a grant link under a base path", () => {
    for (const text of ["https://issuer.example.com/keys#ABCD1234", "https://issuer.example.com/keys/#ABCD1234", " https://Issuer.Example.com/keys#ABCD1234\n"]) {
      const link = parseLink(text)!;
      expect(link).toMatchObject({ kind: "grant", value: "ABCD1234", api: "https://issuer.example.com/keys" });
      expect(link.url).toBe("https://issuer.example.com/keys#ABCD1234");
    }
  });

  test("deploy and pair links", () => {
    const deploy = parseLink("https://issuer.example.com/keys/deploy#ca-0123456789abcdef01234567")!;
    expect(deploy).toMatchObject({ kind: "deploy", value: "ca-0123456789abcdef01234567", api: "https://issuer.example.com/keys" });
    expect(deploy.url).toBe("https://issuer.example.com/keys/deploy#ca-0123456789abcdef01234567");

    // A pairing link has no fragment; one that is there belongs to the page and is dropped.
    for (const text of ["https://issuer.example.com:8443/pair", "https://issuer.example.com:8443/pair/", "https://issuer.example.com:8443/pair#anything"]) {
      const pair = parseLink(text)!;
      expect(pair).toMatchObject({ kind: "pair", value: null, origin: "https://issuer.example.com:8443", api: "https://issuer.example.com:8443", host: "issuer.example.com" });
      expect(pair.url).toBe("https://issuer.example.com:8443/pair");
    }
    expect(parseLink("https://issuer.example.com/keys/pair")).toMatchObject({ kind: "pair", api: "https://issuer.example.com/keys", url: "https://issuer.example.com/keys/pair" });
  });

  test("what is not a link", () => {
    for (const text of [
      "", "ABCD1234", "http://issuer.example.com/#ABCD1234", "shipkey://issuer.example.com/#ABCD1234",
      "https://issuer.example.com/", "https://issuer.example.com", "https://issuer.example.com/keys", "https://issuer.example.com/deploy", "https://issuer.example.com/pair?x=1", "https://issuer.example.com/#", "https://issuer.example.com/#ABC",
      "https://user:pw" + "@issuer.example.com/#ABCD1234", "https://issuer.example.com/?next=x#ABCD1234",
      "https://issuer.example.com/a b#ABCD1234", "https://issuer.example.com/../x#ABCD1234",
      "https://issuer.example.com/deploy#ABCD1234", "https://issuer.example.com/deploy#ca-XYZ",
      "https://issuer.example.com/#ABCD1234/../../grants", "https:///#ABCD1234", "https://issuer.example.com/#%zz",
      `https://issuer.example.com/${"a".repeat(2048)}#ABCD1234`
    ]) {
      expect(parseLink(text)).toBeNull();
    }
  });

  test("this machine's own issuer is a link only when asked", () => {
    expect(parseLink("http://127.0.0.1:8787/#ABCD1234")).toBeNull();
    expect(parseLink("http://127.0.0.1:8787/#ABCD1234", { loopback: true })?.url).toBe("http://127.0.0.1:8787/#ABCD1234");
    expect(parseLink("http://issuer.example.com/#ABCD1234", { loopback: true })).toBeNull();
  });

  test("check codes", () => {
    expect(checkCode(" abcd1234 ")).toBe("ABCD1234");
    expect(checkCode("abcd-1234")).toBe("ABCD-1234");
    expect(checkCode("abcd 1234")).toBeNull();
    expect(checkCode("abcd12345")).toBeNull();
  });

  test("the link for a request is the one the issuer mails", () => {
    expect(linkFor("https://issuer.example.com", "grant", "ABCD1234")).toBe("https://issuer.example.com/#ABCD1234");
    expect(linkFor("https://issuer.example.com/keys/", "grant", "ABCD1234")).toBe("https://issuer.example.com/keys#ABCD1234");
    expect(linkFor("https://issuer.example.com", "deploy", "ca-0123456789abcdef01234567")).toBe("https://issuer.example.com/deploy#ca-0123456789abcdef01234567");
    expect(linkFor("https://issuer.example.com/keys", "pair")).toBe("https://issuer.example.com/keys/pair");
    expect(linkFor("https://issuer.example.com/", "pair")).toBe("https://issuer.example.com/pair");
    for (const [api, kind, value] of [["https://issuer.example.com", "grant", "ABCD1234"], ["https://issuer.example.com/keys", "deploy", "ca-0123456789abcdef01234567"]] as const) {
      expect(parseLink(linkFor(api, kind, value))).toMatchObject({ api, kind, value });
    }
  });

  test("a link inside other text", () => {
    expect(findLink("Waiting for a passkey approval: https://issuer.example.com/deploy#ca-0123456789abcdef01234567")?.kind).toBe("deploy");
    expect(findLink("Open (https://issuer.example.com/keys#ABCD1234), then approve.")?.url).toBe("https://issuer.example.com/keys#ABCD1234");
    expect(findLink("see https://example.com/docs and https://issuer.example.com/#ABCD-1234.")?.value).toBe("ABCD-1234");
    expect(findLink("Pair your phone at https://issuer.example.com/pair.")).toMatchObject({ kind: "pair", url: "https://issuer.example.com/pair" });
    expect(findLink("nothing here: https://example.com/#top")).toBeNull();
    expect(findLink("nor here: https://example.com/docs")).toBeNull();
    expect(findLink("")).toBeNull();
  });
});

describe("addresses and arguments", () => {
  test("an issuer or gateway address is https, or this machine", () => {
    expect(baseUrl("https://issuer.example.com/keys/")).toBe("https://issuer.example.com/keys");
    expect(baseUrl("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    for (const text of ["http://issuer.example.com", "issuer.example.com", "https://user:pw" + "@issuer.example.com", "https://issuer.example.com/?a=1", "https://issuer.example.com/#x", "ftp://issuer.example.com"]) {
      expect(() => baseUrl(text)).toThrow();
    }
  });

  test("flags", () => {
    expect(parseArgs(["--issuer", "https://a", "--json", "--note=two words", "x", "--", "--not-a-flag"])).toEqual({
      flags: { issuer: "https://a", json: true, note: "two words" },
      args: ["x", "--not-a-flag"]
    });
    expect(parseArgs(["--service", "a", "--service", "b"]).flags.service).toEqual(["a", "b"]);
    expect(() => parseArgs(["--issuer"])).toThrow();
  });
});
