# Upgrading the issuer

Notes for people who run their own issuer. Deploy the migrations (`wrangler d1 migrations apply <database> --remote`)
before the Worker, as the deploy workflow in the README does.

## Agent names are reserved (migration 0017)

Applies to issuers that ran a commit between `e20d77b` (workload authorization grants, 2026-12-08) and `0e7c64f`.
Tagged releases up to `v0.4.0` do not contain workload authorization grants and are not affected.

Environment names that start with `wag-` now belong to agents with a
[workload authorization grant](README.md#workload-authorization-grant). Earlier commits let any request ask under such
a name, so an environment could be approved under the name an agent would later use, with an environment key the
agent does not hold. An agent approved into that environment afterwards shared it with whoever held that key: the key
kept renewing, in the profile approved for the agent.

What the update does by itself:

- A request without a workload authorization grant can no longer start an environment under a `wag-` name
  (`400 env_name_reserved`).
- Migration `0017` marks an existing `wag-` environment as an agent's only when every approval of it came with a
  workload authorization grant. Any other `wag-` environment stays unmarked.
- An unmarked `wag-` environment gets nothing more: its environment key, its grant tokens and the agent of that name
  are all refused (`409 env_not_agents`), and the owner is mailed (`agent_name_taken` alert) the first time any of
  them asks. Grants it already holds run until they expire (`tokenHours`), not longer.

What you should do after updating:

1. List the unmarked environments:

   ```sh
   npx wrangler d1 execute <database> --remote --command \
     "SELECT env, profile, approved_by, datetime(approved_at / 1000, 'unixepoch') AS approved FROM env_keys WHERE env LIKE 'wag-%' AND wag = 0"
   ```

   No rows: nothing to do. This is the case for every issuer that never set `WAG_ISSUERS`, unless someone approved a
   request under a `wag-` name by hand.
2. Revoke each one on the approval page (open any of its grants, Revoke). That ends its live grants at once instead
   of at their expiry, deletes its minted Cloudflare tokens and Tailscale keys, and frees the name: the agent then
   asks as a new environment and waits for your passkey once.
3. If one of them was approved for an agent's profile, treat what that profile reads (`read.keys` values) as seen by
   the holder of the old key, and rotate what matters.

An environment of your own that happens to be named `wag-…` and has nothing to do with agents is refused the same
way: revoke it and enrol it again under another name.

## Other changes in the same update

- A grant token gets each standing capability once while that grant of it is live; a second ask answers
  `409 capability_already_given` and alerts the owner. Containers that hold the environment key are not affected.
- A wrong check code no longer closes a request.
- The strangers' per-origin limit and the rate limiter count an IPv6 /64 as one origin.
