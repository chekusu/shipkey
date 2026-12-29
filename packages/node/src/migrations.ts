// The issuer's migrations, embedded so a compiled binary (bun build --compile) carries them. test/node.test.ts checks that
// this list names every file in packages/issuer/migrations.
import m0001 from "../../issuer/migrations/0001_grants.sql" with { type: "text" };
import m0002 from "../../issuer/migrations/0002_minted.sql" with { type: "text" };
import m0003 from "../../issuer/migrations/0003_cleanup.sql" with { type: "text" };
import m0004 from "../../issuer/migrations/0004_ci.sql" with { type: "text" };
import m0005 from "../../issuer/migrations/0005_seal_epochs.sql" with { type: "text" };
import m0006 from "../../issuer/migrations/0006_alerts.sql" with { type: "text" };
import m0007 from "../../issuer/migrations/0007_profiles.sql" with { type: "text" };
import m0008 from "../../issuer/migrations/0008_ci_approvals.sql" with { type: "text" };
import m0009 from "../../issuer/migrations/0009_devices.sql" with { type: "text" };
import m0010 from "../../issuer/migrations/0010_env_caps.sql" with { type: "text" };
import m0011 from "../../issuer/migrations/0011_env_cap_choice.sql" with { type: "text" };
import m0012 from "../../issuer/migrations/0012_grant_why.sql" with { type: "text" };
import m0013 from "../../issuer/migrations/0013_digests.sql" with { type: "text" };
import m0014 from "../../issuer/migrations/0014_wag.sql" with { type: "text" };
import m0015 from "../../issuer/migrations/0015_grant_spend.sql" with { type: "text" };
import m0016 from "../../issuer/migrations/0016_people.sql" with { type: "text" };
import m0017 from "../../issuer/migrations/0017_agent_environments.sql" with { type: "text" };
import m0018 from "../../issuer/migrations/0018_person_history.sql" with { type: "text" };
import m0019 from "../../issuer/migrations/0019_wake.sql" with { type: "text" };
import m0020 from "../../issuer/migrations/0020_drop_wake.sql" with { type: "text" };

export const MIGRATIONS: [string, string][] = [
  ["0001_grants.sql", m0001],
  ["0002_minted.sql", m0002],
  ["0003_cleanup.sql", m0003],
  ["0004_ci.sql", m0004],
  ["0005_seal_epochs.sql", m0005],
  ["0006_alerts.sql", m0006],
  ["0007_profiles.sql", m0007],
  ["0008_ci_approvals.sql", m0008],
  ["0009_devices.sql", m0009],
  ["0010_env_caps.sql", m0010],
  ["0011_env_cap_choice.sql", m0011],
  ["0012_grant_why.sql", m0012],
  ["0013_digests.sql", m0013],
  ["0014_wag.sql", m0014],
  ["0015_grant_spend.sql", m0015],
  ["0016_people.sql", m0016],
  ["0017_agent_environments.sql", m0017],
  ["0018_person_history.sql", m0018],
  ["0019_wake.sql", m0019],
  ["0020_drop_wake.sql", m0020],
];
