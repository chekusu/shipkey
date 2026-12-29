-- A member's phone lists how their requests were decided (src/devices.ts, "decided").
CREATE INDEX grants_person ON grants (person, created_at) WHERE person IS NOT NULL;
