import type { SyncTarget, SyncResult, TargetStatus } from "./types";

export class GitHubTarget implements SyncTarget {
  readonly name = "GitHub Actions";

  async checkStatus(): Promise<TargetStatus> {
    try {
      // Single call: gh auth status checks both installation and authentication
      const proc = Bun.spawn(["gh", "auth", "status"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const stderr = await new Response(proc.stderr).text();
      await proc.exited;
      if (proc.exitCode !== 0) {
        return stderr.includes("not logged") || stderr.includes("no accounts")
          ? "not_authenticated"
          : "not_installed";
      }
      return "ready";
    } catch {
      return "not_installed";
    }
  }

  async isAvailable(): Promise<boolean> {
    const status = await this.checkStatus();
    return status === "ready";
  }

  installHint(status?: TargetStatus): string {
    if (status === "not_authenticated") return "GitHub CLI (gh) is not signed in.\n  Run: gh auth login";
    return (
      "GitHub CLI (gh) not found or not authenticated.\n" +
      "  Install: brew install gh\n" +
      "  Then:    gh auth login"
    );
  }

  /** The value is not among the arguments: `gh secret set` reads it from stdin, and `ps` shows arguments. */
  buildCommand(secretName: string, repo: string): string[] {
    return ["gh", "secret", "set", secretName, "--repo", repo];
  }

  async sync(
    secrets: { name: string; value: string }[],
    repo: string
  ): Promise<SyncResult> {
    const result: SyncResult = { success: [], failed: [] };

    for (const secret of secrets) {
      try {
        const args = this.buildCommand(secret.name, repo);
        const proc = Bun.spawn(args, {
          stdin: new Response(secret.value).body!,
          stdout: "pipe",
          stderr: "pipe",
        });
        const stderr = await new Response(proc.stderr).text();
        const exitCode = await proc.exited;

        if (exitCode !== 0) {
          result.failed.push({ name: secret.name, error: stderr.trim() || `gh exited with ${exitCode}` });
        } else {
          result.success.push(secret.name);
        }
      } catch (err) {
        result.failed.push({
          name: secret.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return result;
  }

  async listSecrets(repo: string): Promise<string[] | null> {
    try {
      const proc = Bun.spawn(["gh", "secret", "list", "--repo", repo, "--json", "name"], { stdout: "pipe", stderr: "pipe" });
      const stdout = await new Response(proc.stdout).text();
      if ((await proc.exited) !== 0) return null;
      const parsed = JSON.parse(stdout);
      return Array.isArray(parsed) ? parsed.map((s: { name?: string }) => s.name).filter((n): n is string => !!n) : null;
    } catch {
      return null;
    }
  }
}
