type BrcFixture = (path: string, init: RequestInit) => Response;
const fixtureModule = "../staging-only/brc-fixture.mjs";
const fixtureBase = "https://red-staging-brc-fixture.invalid/api";
const stagingHostname = "brc-live-mcp-app-staging.azurewebsites.net";

export function assertBrcFixtureConfiguration(env = process.env): boolean {
  const mode = env.RED_ENABLE_STAGING_BRC_FIXTURE;
  if (mode === undefined || mode === "false") {
    if (env.BRC_API_BASE_URL?.replace(/\/$/, "") === fixtureBase) {
      throw new Error("The staging fixture API base requires fixture mode.");
    }
    return false;
  }
  const checks = [
    ["RED_ENABLE_STAGING_BRC_FIXTURE", "true", false],
    ["BRC_DEPLOYMENT_ENV", "staging", false],
    // Azure Linux can omit the slot name. Require its exact read-only default hostname in that case.
    env.WEBSITE_SLOT_NAME
      ? ["WEBSITE_SLOT_NAME", "staging", true] as const
      : ["WEBSITE_DEFAULT_HOSTNAME", stagingHostname, true] as const,
    ["WEBSITE_HOSTNAME", stagingHostname, true],
    ["RED_CONNECT_CONNECTION_STORE", "memory", false],
    ["BRC_API_BASE_URL", fixtureBase, false],
  ] as const;
  const failures: string[] = [];
  for (const [name, expected, ignoreCase] of checks) {
    const actual = env[name];
    if ((ignoreCase ? actual?.toLowerCase() : actual) !== expected) {
      failures.push(`${name}: ${actual ? "unexpected value" : "missing or empty"}`);
    }
  }
  if (failures.length) {
    throw new Error(`BRC fixture requires the RED Azure staging slot and isolated staging configuration. Failed checks: ${failures.join("; ")}.`);
  }
  return true;
}

let handler: Promise<BrcFixture> | undefined;

export async function initializeBrcTransport() {
  if (assertBrcFixtureConfiguration()) {
    handler ??= import(fixtureModule).then(module => module.serveBrcFixture as BrcFixture);
    if (typeof await handler !== "function") throw new Error("Invalid staging BRC fixture artifact.");
  }
}

export async function fetchBrc(url: string, init: RequestInit, networkFetch: typeof fetch = fetch): Promise<Response> {
  const enabled = assertBrcFixtureConfiguration();
  if (!enabled && !handler) return networkFetch(url, init);
  if (!enabled || !url.startsWith(fixtureBase + "/")) {
    throw new Error("BRC fixture rejected a request outside its synthetic API.");
  }
  await initializeBrcTransport();
  return (await handler!)(url.slice(fixtureBase.length), init);
}
