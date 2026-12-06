-- What the asking agent says about its request (grants.ts create() and explain()): why it needs these credentials,
-- in its own words, and the account its environment belongs to (a label, like the environment name; not proof).
-- Shown first in the approval mail, on the approval page and in the approval app.
ALTER TABLE grants ADD COLUMN why TEXT;
ALTER TABLE grants ADD COLUMN account TEXT;
