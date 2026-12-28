-- What the asking agent says apart from its reason (grants.ts create()): what its task is called, and what it will
-- spend and where ({"limitUsd", "estimateUsd", "services"}). Its own word, shown first to whoever approves; written
-- once with the request and never changed, so what was read is what was approved.
ALTER TABLE grants ADD COLUMN title TEXT;
ALTER TABLE grants ADD COLUMN spend TEXT;
