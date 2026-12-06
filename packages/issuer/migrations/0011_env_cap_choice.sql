-- Standing capabilities chosen on the approval page (grants.ts approve()): the environment's grant carries the ones
-- the environment holds, folded into its own credentials, so the shared manifest can stay small and a change to one
-- capability never stops the others.
-- wanted_caps: the standing capabilities the request asked for (JSON list), pre-ticked on the approval page.
ALTER TABLE grants ADD COLUMN wanted_caps TEXT;
-- caps: the standing capabilities folded into this grant when it was issued (JSON {name: capability hash}).
ALTER TABLE grants ADD COLUMN caps TEXT;
