#!/usr/bin/env bun
import { Command } from "commander";
import { scanCommand } from "./commands/scan";
import { pushCommand } from "./commands/push";
import { pullCommand } from "./commands/pull";
import { listCommand } from "./commands/list";
import { syncCommand } from "./commands/sync";
import { setupCommand } from "./commands/setup";
import { rotateCommand } from "./commands/rotate";
import pkg from "../package.json";

const program = new Command();

program
  .name("shipkey")
  .description("Manage developer API keys securely")
  .version(pkg.version);

program.addCommand(scanCommand);
program.addCommand(pushCommand);
program.addCommand(pullCommand);
program.addCommand(listCommand);
program.addCommand(syncCommand);
program.addCommand(setupCommand);
program.addCommand(rotateCommand);

// Actions are async: wait for them, and show a failure as one line instead of a stack trace.
program.parseAsync().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : err}`);
  if (process.env.SHIPKEY_DEBUG && err instanceof Error) console.error(err.stack);
  process.exit(1);
});
