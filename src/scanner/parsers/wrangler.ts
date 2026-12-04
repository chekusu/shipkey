import { readFile } from "fs/promises";
import { join } from "path";

export interface WranglerScanResult {
  projects: string[];
  file: string | null;
  bindings: string[];
}

const TOML_NAME_RE = /^name\s*=\s*"([^"]+)"/m;
// [[kv_namespaces]], [ai], [[durable_objects.bindings]]: the first name of a table header
const TOML_SECTION_RE = /^\s*\[\[?\s*(\w+)[\w.\s]*\]\]?/gm;
const TOML_ROUTE_RE = /^routes?\s*=/m;

const CANDIDATES = ["wrangler.toml", "wrangler.jsonc", "wrangler.json"];

const KNOWN_BINDINGS = new Set([
  "kv_namespaces",
  "r2_buckets",
  "d1_databases",
  "queues",
  "analytics_engine_datasets",
  "ai",
  "durable_objects",
]);

/**
 * Remove comments and trailing commas from JSONC, leaving strings alone:
 * a route like "example.com/*" or a URL with "//" is not a comment.
 */
export function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  // Trailing commas: a comma followed only by whitespace before } or ]. Strings were copied whole above,
  // so scan again with the same string skipping.
  let result = "";
  for (let k = 0; k < out.length; k++) {
    const c = out[k];
    if (c === '"') {
      let j = k + 1;
      while (j < out.length && out[j] !== '"') j += out[j] === "\\" ? 2 : 1;
      result += out.slice(k, j + 1);
      k = j;
    } else if (c === "," && /^\s*[}\]]/.test(out.slice(k + 1))) {
      // drop it
    } else {
      result += c;
    }
  }
  return result;
}

export async function scanWrangler(
  projectRoot: string
): Promise<WranglerScanResult> {
  for (const filename of CANDIDATES) {
    const fullPath = join(projectRoot, filename);
    let content: string;
    try {
      content = await readFile(fullPath, "utf-8");
    } catch {
      continue;
    }

    const projects: string[] = [];
    const bindings: string[] = [];

    if (filename === "wrangler.toml") {
      const match = TOML_NAME_RE.exec(content);
      if (match) projects.push(match[1]);

      // Extract [[section]] bindings
      let sectionMatch: RegExpExecArray | null;
      TOML_SECTION_RE.lastIndex = 0;
      while ((sectionMatch = TOML_SECTION_RE.exec(content)) !== null) {
        const section = sectionMatch[1];
        if (KNOWN_BINDINGS.has(section) && !bindings.includes(section)) {
          bindings.push(section);
        }
      }

      // Check for route/routes
      if (TOML_ROUTE_RE.test(content) && !bindings.includes("routes")) {
        bindings.push("routes");
      }
    } else {
      // wrangler.jsonc or wrangler.json — strip comments then parse
      try {
        const parsed = JSON.parse(stripJsonc(content));
        if (parsed.name) projects.push(parsed.name);

        // Check top-level keys for bindings
        for (const key of Object.keys(parsed)) {
          if (KNOWN_BINDINGS.has(key) && !bindings.includes(key)) {
            bindings.push(key);
          }
        }

        // Check for route/routes
        if ((parsed.route || parsed.routes) && !bindings.includes("routes")) {
          bindings.push("routes");
        }
      } catch {
        // invalid JSON, skip
      }
    }

    if (projects.length > 0) {
      return { projects, file: filename, bindings };
    }
  }

  return { projects: [], file: null, bindings: [] };
}
