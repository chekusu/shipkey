// What a native app needs from the issuer's domain before it can approve anything (the iOS app, chekusu/shipkey-ios):
//
//   GET /.well-known/apple-app-site-association   lets the apps in APPLE_APP_IDS use this domain's passkeys
//                                                 (webcredentials) and open its approval links (applinks)
//   GET /.well-known/shipkey.json                 what this deployment is: name, relying party, where to ask
//
// Both are at the root of the domain whatever BASE_PATH is: that is where iOS and a paired app look. Neither holds
// anything that /keys.json and the approval page do not already say. Without APPLE_APP_IDS no app is named and the
// association answers 404, so a deployment is opened to an app only by its own configuration.
//
// A native passkey assertion carries the origin https://<RP ID>, exactly as the approval page's does, so the
// approval endpoints verify an app's assertion unchanged.

const APP_ID = /^[A-Z0-9]{10}\.[A-Za-z0-9.-]{1,155}$/;

// "<team id>.<bundle id>" entries; anything else in the list is a configuration error.
export function appleAppIds(values: string[]): string[] {
  for (const value of values) if (!APP_ID.test(value)) throw new Error(`APPLE_APP_IDS: "${value.slice(0, 40)}" is not <team id>.<bundle id>`);
  return [...new Set(values)];
}

// The pages a link may open in the app: the approval page (the check code is its fragment), the deploy approval page
// and the pairing page, plus the deployment's own additions (a provisioner on the same domain, say). Under a base path
// the approval page is served at the bare base too, and that is the form approval links take (<base>#CODE).
export function appLinkPaths(base: string, extra: string[]): string[] {
  for (const path of extra) if (!path.startsWith("/") || /[\s"]/.test(path)) throw new Error(`APPLE_APP_LINK_PATHS: "${path.slice(0, 40)}" is not a path`);
  return [...new Set([...(base ? [base] : []), `${base}/`, `${base}/deploy`, `${base}/pair`, ...extra])];
}

export function appSiteAssociation(appIds: string[], paths: string[]) {
  return {
    webcredentials: { apps: appIds },
    applinks: { details: [{ appIDs: appIds, components: paths.map((path) => ({ "/": path })) }] }
  };
}

export interface DeploymentInfo {
  version: 1;
  name: string;
  rpId: string;
  origin: string;             // what a passkey assertion's client data must name
  issuer: string;             // "iss" of its JWTs; public keys at <issuer>/keys.json
  api: string;                // where the endpoints in README.md are (origin + BASE_PATH)
  gatewayAudience: string | null;
  deployApprovals: boolean;   // whether any CI rule waits for a passkey
  apps: string[];             // the apps this deployment names (APPLE_APP_IDS)
  provisioner: string | null; // where its provisioner answers (PROVISIONER_URL): an app takes it only on this origin
  gateway: string | null;     // where its gateway answers (GATEWAY_URL), when the deployment says
  pushRelay: string | null;   // the push relay its devices register with (PUSH_RELAY_URL), or null: pushes, if any, are direct
  kind: "workers" | "node";   // "node": a self-hosted node in the owner's tailnet (packages/node)
}
