// Helper for test/review/github-target.test.ts. Runs in a child process whose PATH holds a stub `gh`
// (Bun.spawn resolves binaries from the process's initial environment).
import { GitHubTarget } from "../../src/targets/github";

const result = await new GitHubTarget().sync([{ name: "NPM_TOKEN", value: process.argv[2] }], "owner/repo");
console.log(JSON.stringify(result));
