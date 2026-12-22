import { pathToFileURL } from "node:url";

export async function checkDiscovery(resource, fetcher = fetch) {
  const endpoint = new URL(resource);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || endpoint.pathname !== "/mcp") {
    throw new Error("Supply the canonical HTTPS /mcp URL.");
  }

  const load = async url => {
    const response = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error("A discovery document was unavailable.");
    return response.json();
  };

  const includes = (values, value) => Array.isArray(values) && values.includes(value);
  const protectedResource = await load(new URL("/.well-known/oauth-protected-resource/mcp", endpoint));
  if (protectedResource.resource !== endpoint.href ||
      !["red.read", "red.write"].every(scope =>
        includes(protectedResource.scopes_supported, `${endpoint.href}/${scope}`))) {
    throw new Error("RED resource metadata does not match the MCP URL and delegated scopes.");
  }

  const authority = protectedResource.authorization_servers?.[0];
  if (protectedResource.authorization_servers?.length !== 1 || authority !== endpoint.origin) {
    throw new Error("RED did not advertise its own origin as the authorization server.");
  }

  const metadata = await load(new URL("/.well-known/oauth-authorization-server", authority));
  if (metadata.issuer !== authority) {
    throw new Error("RED discovery issuer does not match the advertised authorization server.");
  }
  for (const [field, path] of Object.entries({
    authorization_endpoint: "/oauth/authorize", token_endpoint: "/oauth/token", registration_endpoint: "/oauth/register",
  })) {
    if (metadata[field] !== authority + path) {
      throw new Error(`RED discovery is missing a valid ${field}.`);
    }
  }
  if (!includes(metadata.code_challenge_methods_supported, "S256")) {
    throw new Error("RED discovery does not advertise S256.");
  }
  if (!includes(metadata.token_endpoint_auth_methods_supported, "none")) {
    throw new Error("RED discovery does not advertise public-client exchange.");
  }
  if (!includes(metadata.response_types_supported, "code") ||
      (metadata.grant_types_supported && !includes(metadata.grant_types_supported, "authorization_code"))) {
    throw new Error("RED discovery does not advertise authorization code support.");
  }
  if (metadata.authorization_response_iss_parameter_supported !== true) {
    throw new Error("RED discovery does not advertise authorization-response issuer identification.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await checkDiscovery(process.argv[2]);
    console.log("Discovery checks passed. Verify dynamic registration and authorization with each hosted client.");
  } catch {
    console.error("Discovery checks failed. Verify the canonical MCP URL, RED issuer, DCR and S256.");
    process.exitCode = 1;
  }
}
