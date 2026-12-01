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

/**
 * Run a command with `input` written to its stdin, so secrets never appear in argv.
 *
 * Node hands a child a socket, not a pipe, as stdin, and `op` only reads a pipe: given a socket,
 * `op item create -` fails and `op item edit` succeeds without changing anything. So the input
 * goes through `cat`, which gives the command a real pipe. `cmd` and `args` are passed to sh as
 * positional parameters, never parsed as shell text.
 */
export function execInput(
  cmd: string,
  args: string[],
  input: string,
  env?: Record<string, string | undefined>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "/bin/sh",
      ["-c", 'cat | "$0" "$@"', cmd, ...args],
      { maxBuffer: 10 * 1024 * 1024, env: env ?? process.env },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`${cmd} ${args.slice(0, 2).join(" ")} failed: ${stderr?.trim() || "exit " + (err as any).code}`));
        else resolve(stdout.trim());
      },
    );
    child.stdin?.end(input);
  });
}
