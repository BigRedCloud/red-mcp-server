import assert from "node:assert/strict";
import test from "node:test";
import { checkDiscovery } from "./check-openai-oauth-discovery.mjs";

const resource = "https://red.example.test/mcp";
const authority = "https://red.example.test";
const metadata = {
  issuer: authority,
  authorization_endpoint: authority + "/oauth/authorize",
  token_endpoint: authority + "/oauth/token",
  registration_endpoint: authority + "/oauth/register",
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
  authorization_response_iss_parameter_supported: true,
  response_types_supported: ["code"],
};

function fixtures(overrides = {}) {
  return async url => Response.json(String(url).endsWith("/oauth-protected-resource/mcp") ? {
    resource, authorization_servers: [authority],
    scopes_supported: [resource + "/red.read", resource + "/red.write"],
  } : { ...metadata, ...overrides });
}

test("checks RED resource and authorization discovery without credentials", async () => {
  await checkDiscovery(resource, fixtures());
});

test("blocks missing PKCE, an incompatible client method, and foreign token endpoints", async () => {
  await assert.rejects(checkDiscovery(resource, fixtures({ code_challenge_methods_supported: ["plain"] })), /S256/);
  await assert.rejects(checkDiscovery(resource, fixtures({ token_endpoint_auth_methods_supported: ["client_secret_post"] })), /public-client/);
  await assert.rejects(checkDiscovery(resource, fixtures({ token_endpoint: "https://other.example/token" })), /token_endpoint/);
});
