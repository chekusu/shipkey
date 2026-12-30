// What a native app needs from the issuer's domain before it can approve anything (the iOS app, chekusu/shipkey-ios,
// and the Android app, apps/android):
//
//   GET /.well-known/apple-app-site-association   lets the apps in APPLE_APP_IDS use this domain's passkeys
//                                                 (webcredentials) and open its approval links (applinks)
//   GET /.well-known/assetlinks.json              the same for the Android apps in ANDROID_APPS
//   GET /.well-known/shipkey.json                 what this deployment is: name, relying party, where to ask
//
// Both are at the root of the domain whatever BASE_PATH is: that is where iOS, Android and a paired app look. Neither holds
// anything that /keys.json and the approval page do not already say. Without APPLE_APP_IDS or ANDROID_APPS no app is
// named and the association answers 404, so a deployment is opened to an app only by its own configuration.
//
// On iOS a native passkey assertion carries the origin https://<RP ID>, exactly as the approval page's does. On Android
// it carries the app's own, android:apk-key-hash:<hash of its signing certificate>, so the approval endpoints take the
// origins of the builds in ANDROID_APPS beside the page's, and of no other app.

import { b64urlEncode } from "./crypto";

const APP_ID = /^[A-Z0-9]{10}\.[A-Za-z0-9.-]{1,155}$/;

// "<team id>.<bundle id>" entries; anything else in the list is a configuration error.
export function appleAppIds(values: string[]): string[] {
  for (const value of values) if (!APP_ID.test(value)) throw new Error(`APPLE_APP_IDS: "${value.slice(0, 40)}" is not <team id>.<bundle id>`);
  return [...new Set(values)];
}

const ANDROID_APP = /^([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+):([0-9a-f]{64})$/;

// "<application id>:<SHA-256 of the signing certificate>" entries (hex, with or without the colons keytool prints),
// as lower-case hex without colons; anything else in the list is a configuration error.
export function androidApps(values: string[]): string[] {
  return [...new Set(values.map((value) => {
    const at = value.indexOf(":");
    const app = `${value.slice(0, at)}:${value.slice(at + 1).replace(/:/g, "").toLowerCase()}`;
    if (at < 0 || !ANDROID_APP.test(app)) throw new Error(`ANDROID_APPS: "${value.slice(0, 40)}" is not <application id>:<certificate SHA-256>`);
    return app;
  }))];
}

const certificateOf = (app: string) => app.slice(app.indexOf(":") + 1);

// What Android writes into the client data of an assertion made in one of these apps.
export function androidOrigins(apps: string[]): string[] {
  return [...new Set(apps.map((app) => `android:apk-key-hash:${b64urlEncode(Uint8Array.from(certificateOf(app).match(/../g)!, (byte) => parseInt(byte, 16)))}`))];
}

export function assetLinks(apps: string[]) {
  return apps.map((app) => ({
    relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
    target: {
      namespace: "android_app",
      package_name: app.slice(0, app.indexOf(":")),
      sha256_cert_fingerprints: [certificateOf(app).toUpperCase().match(/../g)!.join(":")]
    }
  }));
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
  androidApps: string[];      // the Android builds it names (ANDROID_APPS), which are the ones that may use its passkeys
  provisioner: string | null; // where its provisioner answers (PROVISIONER_URL): an app takes it only on this origin
  gateway: string | null;     // where its gateway answers (GATEWAY_URL), when the deployment says
  pushRelay: string | null;   // the push relay its devices register with (PUSH_RELAY_URL), or null: pushes, if any, are direct
  kind: "workers" | "node";   // "node": a self-hosted node in the owner's tailnet (packages/node)
}
