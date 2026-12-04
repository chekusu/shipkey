#!/usr/bin/env bun
import { Command } from "commander";
import { scanCommand } from "./commands/scan";
import { pushCommand } from "./commands/push";
import { pullCommand } from "./commands/pull";
import { listCommand } from "./commands/list";
import { syncCommand } from "./commands/sync";
import { setCommand } from "./commands/set";
import { statusCommand } from "./commands/status";
import { rotateCommand } from "./commands/rotate";
import pkg from "../package.json";

const program = new Command();

program
  .name("shipkey")
  .description("Move your API keys into your password manager and from there to where they must live")
  .version(pkg.version);

program.addCommand(scanCommand);
program.addCommand(pushCommand);
program.addCommand(pullCommand);
program.addCommand(listCommand);
program.addCommand(syncCommand);
program.addCommand(setCommand);
program.addCommand(statusCommand);

// The browser wizard is gone: it needed a local web server that any open page could reach.
program
  .command("setup", { hidden: true })
  .allowUnknownOption()
  .argument("[args...]")
  .action(() => {
    console.error(
      [
        "shipkey setup (the browser wizard) was removed in 0.4.0. In the terminal:",
        "  shipkey scan            find the keys this project needs",
        "  shipkey push            store what your local env files hold",
        "  shipkey set <FIELD>     type or pipe in one key",
        "  shipkey status          see what is missing or out of date",
      ].join("\n"),
    );
    process.exitCode = 1;
  });
program.addCommand(rotateCommand);

// Actions are async: wait for them, and show a failure as one line instead of a stack trace.
program.parseAsync().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : err}`);
  if (process.env.SHIPKEY_DEBUG && err instanceof Error) console.error(err.stack);
  process.exit(1);
});
