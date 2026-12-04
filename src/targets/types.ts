export type TargetStatus = "not_installed" | "not_authenticated" | "ready";

export interface SyncTarget {
  readonly name: string;
  isAvailable(): Promise<boolean>;
  checkStatus(): Promise<TargetStatus>;
  /** What to tell the person; `status` says whether the CLI is missing or only signed out. */
  installHint(status?: TargetStatus): string;
  sync(
    secrets: { name: string; value: string }[],
    destination: string
  ): Promise<SyncResult>;
  /** Names of the secrets the destination holds now (never their values), or null when it cannot be asked. */
  listSecrets?(destination: string): Promise<string[] | null>;
}

export interface SyncResult {
  success: string[];
  failed: { name: string; error: string }[];
}
