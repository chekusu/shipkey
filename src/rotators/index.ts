import type { Rotator } from "./types";
import { CloudflareTokenRotator } from "./cloudflare";

export const ROTATORS: Record<string, () => Rotator> = {
  cloudflare: () => new CloudflareTokenRotator(),
};

export function getRotator(name: string): Rotator {
  const make = ROTATORS[name];
  if (!make) throw new Error(`No rotator "${name}". Available: ${Object.keys(ROTATORS).join(", ")}`);
  return make();
}
