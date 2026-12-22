// Fail closed if a test forgets to mock an external service. Local HTTP fixtures
// remain supported; no hostnames are resolved to decide whether they are local.
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";

let blockedConnections = 0;
function blockExternalConnection() {
  blockedConnections++;
  // Do not include URLs, headers or socket options: they may contain secrets.
  throw new Error("External network access is disabled in tests; mock the service boundary.");
}

function isLoopback(host) {
  return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host);
}

const realFetch = globalThis.fetch;
globalThis.fetch = async function (input, init) {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!isLoopback(url.hostname)) blockExternalConnection();
  return realFetch(input, init);
};

const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  // Node normalizes connect arguments to [options, callback] internally.
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (options && typeof options === "object" && !options.path) {
    if (!isLoopback(options.host ?? "localhost")) blockExternalConnection();
  } else if (typeof options === "number") {
    if (!isLoopback(typeof args[1] === "string" ? args[1] : "localhost")) blockExternalConnection();
  }
  return Reflect.apply(realConnect, this, args);
};
syncBuiltinESMExports();

// Also fail the worker if production error handling catches the blocked call.
process.on("exit", () => {
  if (blockedConnections > 0) {
    console.error("Test attempted an unmocked external connection.");
    process.exitCode = 1;
  }
});
