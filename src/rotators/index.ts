import type { Rotator } from "./types";
import { CloudflareTokenRotator } from "./cloudflare";
import { ManualRotator } from "./manual";
import { readSecretInput } from "../prompt";

export const ROTATORS: Record<string, () => Rotator> = {
  cloudflare: () => new CloudflareTokenRotator(),
  manual: () => new ManualRotator(() => readSecretInput("New value (not shown)")),
};

export function getRotator(name: string): Rotator {
  const make = ROTATORS[name];
  if (!make) throw new Error(`No rotator "${name}". Available: ${Object.keys(ROTATORS).join(", ")}`);
  return make();
}
