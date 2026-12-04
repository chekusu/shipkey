export interface ParsedVar {
  key: string;
  value: string;
}

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/** Index of the quote that closes a value opened at `from - 1`, or -1. A backslash escapes in double quotes only. */
function closingQuote(text: string, from: number, quote: string): number {
  for (let i = from; i < text.length; i++) {
    if (quote === '"' && text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] === quote) return i;
  }
  return -1;
}

function unescapeDouble(s: string): string {
  return s.replace(/\\([nr"\\])/g, (_, c: string) => (c === "n" ? "\n" : c === "r" ? "\r" : c));
}

/**
 * Parse an env file the way dotenv, wrangler and a shell read it:
 * `export KEY=…`, values in single or double quotes (which may span lines),
 * `\n` in double quotes, and `# comments` after an unquoted value.
 * What `mergeEnvContent` writes is read back unchanged.
 */
export function parseDotenv(content: string): ParsedVar[] {
  const results: ParsedVar[] = [];
  const text = content.replace(/\r\n/g, "\n");
  let pos = 0;

  while (pos < text.length) {
    let lineEnd = text.indexOf("\n", pos);
    if (lineEnd === -1) lineEnd = text.length;
    const line = text.slice(pos, lineEnd);
    const next = lineEnd + 1;

    const match = /^\s*(?:export\s+)?([^=\s#][^=]*?)\s*=/.exec(line);
    if (!match || line.trimStart().startsWith("#") || !KEY_RE.test(match[1])) {
      pos = next;
      continue;
    }
    const key = match[1];
    let valueStart = pos + match[0].length;
    while (valueStart < lineEnd && (text[valueStart] === " " || text[valueStart] === "\t")) valueStart++;

    const quote = text[valueStart];
    if (quote === '"' || quote === "'") {
      const close = closingQuote(text, valueStart + 1, quote);
      // Only whitespace or a comment may follow the closing quote; otherwise the quote is part of a plain value.
      const tailEnd = close === -1 ? -1 : text.indexOf("\n", close) === -1 ? text.length : text.indexOf("\n", close);
      if (close !== -1 && /^\s*(#.*)?$/.test(text.slice(close + 1, tailEnd))) {
        const inner = text.slice(valueStart + 1, close);
        results.push({ key, value: quote === '"' ? unescapeDouble(inner) : inner });
        pos = tailEnd + 1;
        continue;
      }
    }

    // From the "=" on, so that a comment right after it ("KEY=  # note") is seen as one.
    let value = text.slice(pos + match[0].length, lineEnd);
    const comment = value.search(/\s#/);
    if (comment !== -1) value = value.slice(0, comment);
    results.push({ key, value: value.trim() });
    pos = next;
  }

  return results;
}
