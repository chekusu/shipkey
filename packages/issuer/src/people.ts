// The people of a deployment: owners, who may approve everything, and members, who answer for their own environments.
//
// An APPROVERS entry may name its "person" and "role" ("owner", the default, or "member"). A person may have several
// entries, one per passkey. Without members nothing here changes anything: every approver is an owner.
//
//   - A member approves green and yellow capabilities, and the grant profiles in MEMBER_PROFILES, for environments that
//     are theirs. Everything else of theirs they confirm (a passkey signature too), and an owner approves.
//   - An owner approves anything, confirmed or not.
//   - Deploys, products, vaults and the like are the owners' alone: those paths are given only the owners' passkeys.
//
// Whose an environment is comes from a passkey signature: the enrolment code a member made, or the member who confirmed
// or approved its first request. Never from what an agent writes (its "account" is a label).

import type { Approver } from "./webauthn";

export type Role = "owner" | "member";

export function ownersOf(approvers: Approver[]): Approver[] {
  return approvers.filter((item) => item.role !== "member");
}

// Members' "person" names, each once.
export function membersOf(approvers: Approver[]): string[] {
  return [...new Set(approvers.filter((item) => item.role === "member").map((item) => item.person!))];
}

// What somebody is now. No person: the owners'. Null: a person no longer configured, who may do nothing.
export function roleOf(approvers: Approver[], person: string | null | undefined): Role | null {
  if (!person) return "owner";
  const found = approvers.find((item) => item.person === person);
  return found ? found.role ?? "owner" : null;
}
