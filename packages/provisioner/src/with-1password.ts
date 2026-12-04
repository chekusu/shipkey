// The provisioner with 1Password as a vault (src/onepassword.ts): a deployment that connects one names this file as
// its "main" and builds the SDK's loader first (README.md, "1Password"). src/index.ts alone needs no dependency.
import worker from "./index";
import { onePasswordReader, type OnePasswordSdk } from "./onepassword";
import { registerVaultReader } from "./vault";

// Loaded on first use, not at startup: the SDK's core is 15 MB of WebAssembly.
registerVaultReader("1password", onePasswordReader(() => import("@1password/sdk") as unknown as Promise<OnePasswordSdk>));

export default worker;
