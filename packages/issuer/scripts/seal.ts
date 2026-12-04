// Seals a secret to an issuer's configuration key (src/sealed.ts). The value is read from standard input, so it is
// in no command line and no shell history; what is printed is safe to commit.
//
//   bun scripts/seal.ts https://issuer.example.com APNS_KEY < AuthKey_XXXXXXXXXX.p8
//   -> put the output into the configuration as APNS_KEY_SEALED
import { sealValue } from "../src/sealed";

const [origin, name] = process.argv.slice(2);
if (!origin || !/^[A-Z][A-Z0-9_]*$/.test(name ?? "")) {
  console.error("usage: bun scripts/seal.ts <issuer url> <NAME> < secret");
  process.exit(2);
}
const res = await fetch(`${origin.replace(/\/$/, "")}/config-key.json`);
if (!res.ok) {
  console.error(`the issuer answered HTTP ${res.status} for its configuration key`);
  process.exit(1);
}
const { publicKey } = (await res.json()) as { publicKey: string };
const value = await new Response(Bun.stdin.stream()).text();
if (!value.trim()) {
  console.error("nothing on standard input");
  process.exit(2);
}
console.log(await sealValue(publicKey, name, value));
