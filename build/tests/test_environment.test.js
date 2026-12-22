import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
function probe(source, env = {}) {
    return spawnSync(process.execPath, ["--import", "./scripts/test_environment.mjs", "--input-type=module", "-e", source], {
        cwd: process.cwd(), env: { ...process.env, ...env }, encoding: "utf8", timeout: 15_000, windowsHide: true,
    });
}
test("test workers discard inherited service credentials and disable operator dotenv files", () => {
    const names = ["BRC_TEST_API_KEY", "RED_CONNECT_COSMOS_CONNECTION_STRING", "FRESHDESK_API_KEY", "AZURE_STORAGE_CONNECTION_STRING", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AWS_SECRET_ACCESS_KEY"];
    const inherited = Object.fromEntries(names.map((name) => [name, "synthetic-inherited-secret"]));
    const result = probe(`console.log(JSON.stringify({ remaining: ${JSON.stringify(names)}.filter(name => process.env[name]), mode: process.env.NODE_ENV, store: process.env.RED_CONNECT_CONNECTION_STORE, dotenv: process.env.DOTENV_CONFIG_PATH, telemetry: process.env.APPLICATIONINSIGHTS_CONNECTION_STRING }));`, inherited);
    assert.equal(result.status, 0, result.stderr);
    const state = JSON.parse(result.stdout);
    assert.deepEqual(state.remaining, []);
    assert.equal(state.mode, "test");
    assert.equal(state.store, "memory");
    assert.equal(state.telemetry, "");
    assert.match(state.dotenv, /\.env\.disabled-for-local-tests$/);
});
test("unmocked fetch, HTTP and raw socket requests fail without reaching an external endpoint", () => {
    for (const source of [
        `await fetch('https://service.example.invalid/path?token=synthetic-secret').catch(() => {});`,
        `import https from 'node:https'; try { https.get('https://service.example.invalid/'); } catch {}`,
        `import net from 'node:net'; try { net.connect({ host: 'service.example.invalid', port: 443 }); } catch {}`,
    ]) {
        const result = probe(source);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /unmocked external connection/);
        assert.equal(result.stderr.includes("synthetic-secret"), false);
        assert.equal(result.stderr.includes("service.example.invalid"), false);
    }
});
test("network guard permits mocked boundaries and existing loopback HTTP fixtures", () => {
    const result = probe(`
    import http from 'node:http';
    import assert from 'node:assert/strict';
    const server = http.createServer((_req, res) => res.end('local fixture'));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const response = await fetch('http://127.0.0.1:' + server.address().port);
      assert.equal(await response.text(), 'local fixture');
      globalThis.fetch = async () => new Response('mocked');
      assert.equal(await (await fetch('https://service.example.invalid')).text(), 'mocked');
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  `);
    assert.equal(result.status, 0, result.stderr);
});
