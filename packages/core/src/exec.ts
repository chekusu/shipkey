import { execFile, exec as execCb } from "node:child_process";

export function exec(
  cmd: string,
  args: string[],
  env?: Record<string, string | undefined>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { maxBuffer: 10 * 1024 * 1024, env: env ?? process.env },
      (err, stdout, stderr) => {
        if (err)
          reject(new Error(`${cmd} failed: ${stderr?.trim() || err.message}`));
        else resolve(stdout.trim());
      },
    );
  });
}

export function execShell(
  command: string,
  env?: Record<string, string | undefined>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execCb(
      command,
      { maxBuffer: 10 * 1024 * 1024, env: env ?? process.env },
      (err, stdout, stderr) => {
        if (err)
          reject(new Error(`shell failed: ${stderr?.trim() || err.message}`));
        else resolve(stdout.trim());
      },
    );
  });
}

/** Run a command with `input` written to its stdin, so secrets never appear in argv. */
export function execInput(
  cmd: string,
  args: string[],
  input: string,
  env?: Record<string, string | undefined>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      cmd,
      args,
      { maxBuffer: 10 * 1024 * 1024, env: env ?? process.env },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`${cmd} ${args.slice(0, 2).join(" ")} failed: ${stderr?.trim() || "exit " + (err as any).code}`));
        else resolve(stdout.trim());
      },
    );
    child.stdin?.end(input);
  });
}
