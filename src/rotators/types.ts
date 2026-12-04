/**
 * A rotator replaces one secret with a fresh one at its provider.
 * `rotate` returns the new value and, when the provider keeps the old one alive,
 * a `revokeOld` step that the caller runs only after the new value is saved everywhere.
 */
export interface RotationResult {
  value: string;
  /** Present when the old secret still works until revoked. */
  revokeOld?: () => Promise<void>;
  /** What the person has to do themselves to end the old secret, said only after every target has the new one. */
  manualRevoke?: string;
  /** Shown to the person: what was rotated, never the value. */
  note: string;
}

export interface Rotator {
  readonly name: string;
  rotate(current: string, options: Record<string, string>): Promise<RotationResult>;
}
