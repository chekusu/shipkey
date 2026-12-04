import type { Readable } from "stream";

/**
 * Read one secret value from the person, never from the command line (which `ps` and the shell
 * history keep).
 *
 * - At a terminal: asks with `label` and does not echo what is typed.
 * - Piped (`op read … | shipkey set FIELD`, `shipkey set FIELD < file`): reads stdin to its end
 *   and drops one trailing newline.
 */
export async function readSecretInput(
  label: string,
  input: Readable & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown } = process.stdin,
  output: { write(s: string): unknown } = process.stderr,
): Promise<string> {
  if (!input.isTTY || !input.setRawMode) {
    const chunks: Buffer[] = [];
    for await (const chunk of input) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  }

  output.write(`${label}: `);
  input.setRawMode(true);
  input.resume();
  try {
    return await new Promise<string>((resolve, reject) => {
      let value = "";
      const onData = (chunk: Buffer | string) => {
        for (const ch of chunk.toString("utf8")) {
          if (ch === "\r" || ch === "\n" || ch === "\u0004") {
            input.off("data", onData);
            output.write("\n");
            return resolve(value);
          }
          if (ch === "\u0003") {
            input.off("data", onData);
            output.write("\n");
            return reject(new Error("Cancelled"));
          }
          if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
          else if (ch >= " ") value += ch;
        }
      };
      input.on("data", onData);
    });
  } finally {
    input.setRawMode(false);
    input.pause();
  }
}
