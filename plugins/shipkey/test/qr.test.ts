// The QR encoder against a reference encoder: every module, for both levels and all eight masks, from the smallest
// code to a large one. A code the app cannot scan is a link the person cannot open.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fixtures from "./qr-fixtures.json";
import { qrModules, qrSvg, qrText } from "../skills/shipkey/qr.mjs";

const rows = (modules: boolean[][]) => modules.map((row) => row.map((cell) => (cell ? "1" : "0")).join(""));
const digest = (modules: boolean[][]) => createHash("sha256").update(rows(modules).join("\n")).digest("hex").slice(0, 16);

describe("QR codes", () => {
  test("match the reference encoder module by module", () => {
    let checked = 0;
    for (const item of fixtures.cases) {
      for (const level of ["L", "M"] as const) {
        for (let mask = 0; mask < 8; mask++) {
          const modules = qrModules(item.text, { level, mask });
          expect(modules.length).toBe((item.sizes as Record<string, number>)[level]);
          expect(digest(modules)).toBe((item.sha256 as Record<string, string>)[`${level}${mask}`]);
          checked++;
        }
      }
    }
    expect(checked).toBe(fixtures.cases.length * 16);
    expect(Math.max(...fixtures.cases.map((item) => item.sizes.M))).toBeGreaterThan(100);
  });

  test("the mask chosen by itself is one of the eight", () => {
    const text = "https://issuer.example.com/deploy#ca-0123456789abcdef01234567";
    const chosen = digest(qrModules(text));
    expect(Array.from({ length: 8 }, (_, mask) => digest(qrModules(text, { mask })))).toContain(chosen);
  });

  test("finder patterns and size", () => {
    const modules = qrModules("https://issuer.example.com/#ABCD-1234");
    const size = modules.length;
    expect((size - 17) % 4).toBe(0);
    for (const [x, y] of [[0, 0], [size - 7, 0], [0, size - 7]]) {
      expect(rows(modules.slice(y, y + 7).map((row) => row.slice(x, x + 7)))).toEqual(["1111111", "1000001", "1011101", "1011101", "1011101", "1000001", "1111111"]);
    }
  });

  test("text for a dark background, a light one and a terminal", () => {
    const text = "https://issuer.example.com/#ABCD-1234";
    const size = qrModules(text).length;
    const dark = qrText(text).split("\n");
    expect(dark.length).toBe(Math.ceil((size + 4) / 2));
    expect(dark.every((line) => [...line].length === size + 4)).toBe(true);
    // On a dark background the quiet zone is drawn; on a light one it is left empty.
    expect(dark[0]).toBe("█".repeat(size + 4));
    const light = qrText(text, { invert: true }).split("\n");
    expect(light[0].trim()).toBe("");
    // The two are each other's negative.
    const flip: Record<string, string> = { "█": " ", " ": "█", "▀": "▄", "▄": "▀" };
    expect(dark.slice(0, -1).map((line) => [...line].map((ch) => flip[ch]).join(""))).toEqual(light.slice(0, -1));
    const ansi = qrText(text, { ansi: true }).split("\n");
    expect(ansi.every((line) => line.startsWith("\u001b[30;47m") && line.endsWith("\u001b[0m"))).toBe(true);
  });

  test("an image", () => {
    const text = "https://issuer.example.com/#ABCD-1234";
    const svg = qrSvg(text);
    const size = qrModules(text).length + 8;
    expect(svg).toContain(`viewBox="0 0 ${size} ${size}"`);
    expect((svg.match(/h1v1h-1z/g) ?? []).length).toBe(qrModules(text).flat().filter(Boolean).length);
  });

  test("what does not fit is refused", () => {
    expect(() => qrModules("x".repeat(3000))).toThrow("too long");
    expect(() => qrModules("x", { level: "H" as never })).toThrow("level");
  });
});
