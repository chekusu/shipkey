import { Command } from "commander";
import { resolve, join } from "path";
import { writeFile } from "fs/promises";
import { scanProject, printScanSummary } from "../scanner/project";
import { loadConfigIfPresent, mergeConfigs } from "../config";
import { TICK } from "../symbols";

export const scanCommand = new Command("scan")
  .description("Scan project and generate shipkey.json (an existing one is updated, not replaced)")
  .option("--dry-run", "print results without writing shipkey.json")
  .argument("[dir]", "project directory", ".")
  .action(async (dir: string, opts: { dryRun?: boolean }) => {
    const projectRoot = resolve(dir);
    console.log(`Scanning ${projectRoot}...\n`);

    const result = await scanProject(projectRoot);
    printScanSummary(result);

    // An existing shipkey.json holds choices the scan cannot find again (vault, backend, rotation,
    // hand-written targets): what the scan found is merged into it.
    const existing = await loadConfigIfPresent(projectRoot);
    const config = existing ? mergeConfigs(existing, result.config) : result.config;

    if (!opts.dryRun) {
      const outPath = join(projectRoot, "shipkey.json");
      await writeFile(outPath, JSON.stringify(config, null, 2) + "\n");
      console.log(`\n  ${TICK} ${existing ? "Updated" : "Written"} shipkey.json`);
    } else {
      console.log(`\n  (dry-run: shipkey.json not written)`);
    }
  });
