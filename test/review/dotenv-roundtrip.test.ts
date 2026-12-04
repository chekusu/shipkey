import { describe, test, expect } from "bun:test";
import { parseDotenv } from "../../src/scanner/parsers/dotenv";
import { formatEnvValue, mergeEnvContent } from "../../src/env-writer";

describe("parseDotenv reads what tools and people write", () => {
  test("export prefix, inline comments and spaces around =", () => {
    expect(
      parseDotenv(["export API_KEY=abc", "PORT = 3000   # the port", "URL=https://x.dev/#frag", "EMPTY=  # nothing"].join("\n")),
    ).toEqual([
      { key: "API_KEY", value: "abc" },
      { key: "PORT", value: "3000" },
      { key: "URL", value: "https://x.dev/#frag" },
      { key: "EMPTY", value: "" },
    ]);
  });

  test("quoted values keep # and edge spaces; a comment may follow the closing quote", () => {
    expect(parseDotenv(`A=" x # y "  # note\nB='it"s \\n raw'\n`)).toEqual([
      { key: "A", value: " x # y " },
      { key: "B", value: 'it"s \\n raw' },
    ]);
  });

  test("double-quoted values span lines and expand \\n", () => {
    expect(parseDotenv(`PEM="-----BEGIN-----\nabc\n-----END-----"\nNEXT=1\nONE="a\\nb"\n`)).toEqual([
      { key: "PEM", value: "-----BEGIN-----\nabc\n-----END-----" },
      { key: "NEXT", value: "1" },
      { key: "ONE", value: "a\nb" },
    ]);
  });

  test("an unclosed quote does not swallow the lines after it", () => {
    expect(parseDotenv(`A="abc\nB="x"\n`)).toEqual([
      { key: "A", value: '"abc' },
      { key: "B", value: "x" },
    ]);
  });

  test("lines that are no assignment are skipped", () => {
    expect(parseDotenv("just words\n=novalue\nmy key=1\nOK=1\r\n")).toEqual([{ key: "OK", value: "1" }]);
  });
});

describe("what the writer writes, the parser reads back", () => {
  const values = [
    "plain",
    "with space inside",
    " leading and trailing ",
    "hash # inside",
    '{"type":"service_account","key":"a#b"}',
    "C:\\path\\with#hash",
    "-----BEGIN KEY-----\nline1\nline2\n-----END KEY-----",
    'multi\nline with "quotes" and \\ backslash',
    "'starts with a quote",
    '"starts with a double quote',
    "it's # both ' and \" here",
    "",
  ];
  for (const value of values) {
    test(JSON.stringify(value), () => {
      const content = mergeEnvContent("", { KEY: value, AFTER: "1" });
      expect(parseDotenv(content)).toEqual([
        { key: "KEY", value },
        { key: "AFTER", value: "1" },
      ]);
      // Writing the same values again changes nothing.
      expect(mergeEnvContent(content, { KEY: value, AFTER: "1" })).toBe(content);
    });
  }

  test("a value with quotes or backslashes on one line is single-quoted, which every reader takes literally", () => {
    expect(formatEnvValue('{"a":"b#c"}')).toBe(`'{"a":"b#c"}'`);
    expect(formatEnvValue("a\\b#c")).toBe("'a\\b#c'");
    expect(formatEnvValue("plain")).toBe("plain");
    expect(formatEnvValue("a\nb")).toBe('"a\\nb"');
  });
});

describe("mergeEnvContent and export lines", () => {
  test("updates `export KEY=` in place and keeps the prefix", () => {
    const merged = mergeEnvContent("export A=1\nB=2\n", { A: "new" });
    expect(merged).toBe("export A=new\nB=2\n");
  });

  test("an export line after an updated key is not taken for a leftover of its value", () => {
    const merged = mergeEnvContent("A=1\nexport KEEP=me\n", { A: "2" });
    expect(merged).toBe("A=2\nexport KEEP=me\n");
  });
});
