-- Which environments belong to an agent with a workload authorization grant (wag.ts). An agent proves itself with its
-- platform's grant, never with an environment key, so the two kinds are kept apart: a grant request that comes with a
-- workload authorization grant is answered only from an environment marked here, and a request that comes without one
-- never is. Set when an agent's request is approved (grants.ts).
ALTER TABLE env_keys ADD COLUMN wag INTEGER NOT NULL DEFAULT 0;
-- Environments from before this column: an agent's only when every approval of it came with a workload authorization
-- grant. Anything else stays 0, and its owner revokes it before the agent of that name is approved.
UPDATE env_keys SET wag = 1
WHERE env LIKE 'wag-%'
  AND EXISTS (SELECT 1 FROM grants g WHERE g.env = env_keys.env AND g.env_key = 'wag' AND g.approved_at IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM grants g WHERE g.env = env_keys.env AND g.env_key IN ('issued', 'presented'));
-- Where a stranger's request came from, for the limit on requests waiting from one place: the address, or for IPv6
-- the /64 it is in (one machine holds a whole /64). NULL on older rows, which are compared by requested_from.
ALTER TABLE grants ADD COLUMN origin TEXT;
