import type { Rotator, RotationResult } from "./types";

/**
 * For providers with no API to roll a key (most model and payment APIs): the person makes the
 * new key in the provider's dashboard and hands it over; shipkey does the rest of the rotation
 * (save, sync every target that lists it) and, once every target has it, tells them to delete
 * the old key there. The old key keeps working until they do, so nothing breaks in between.
 */
export class ManualRotator implements Rotator {
  readonly name = "manual";

  constructor(private readonly ask: (current: string, options: Record<string, string>) => Promise<string>) {}

  async rotate(current: string, options: Record<string, string>): Promise<RotationResult> {
    const value = (await this.ask(current, options)).trim();
    if (!value) throw new Error("No new value given; nothing was changed");
    if (value === current) throw new Error("The new value is the same as the stored one; nothing was changed");
    return {
      value,
      note: "new value taken from you",
      // The old key cannot be revoked from here. This step only runs once every target has the new one.
      manualRevoke: options.revoke_url
        ? `Delete the old key at ${options.revoke_url}`
        : "Delete the old key in the provider's dashboard",
    };
  }
}
