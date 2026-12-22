import { generateKeyPairSync, sign } from "node:crypto";
import http from "node:http";
import https from "node:https";
// Generate a short-lived self-signed X.509 certificate entirely in memory.
// The test browser ignores certificate errors; no OS trust or key files change.
export function testTlsCredentials() {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const der = (tag, ...parts) => {
        const body = Buffer.concat(parts);
        const size = body.length;
        const length = size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 255];
        return Buffer.concat([Buffer.from([tag, ...length]), body]);
    };
    const sequence = (...parts) => der(0x30, ...parts);
    const algorithm = Buffer.from("300d06092a864886f70d01010b0500", "hex"); // sha256WithRSAEncryption
    const name = sequence(der(0x31, sequence(Buffer.from("0603550403", "hex"), der(0x0c, Buffer.from("RED loopback test")))));
    const time = (ms) => der(0x18, Buffer.from(new Date(ms).toISOString().replace(/[-:T]/g, "").replace(/\.\d{3}Z$/, "Z")));
    const validity = sequence(time(Date.now() - 60_000), time(Date.now() + 3_600_000));
    const tbs = sequence(der(0x02, Buffer.from([1])), algorithm, name, validity, name, publicKey.export({ type: "spki", format: "der" }));
    const certificate = sequence(tbs, algorithm, der(0x03, Buffer.from([0]), sign("sha256", tbs, privateKey)));
    return {
        key: privateKey.export({ type: "pkcs8", format: "pem" }),
        cert: "-----BEGIN CERTIFICATE-----\n" + certificate.toString("base64").match(/.{1,64}/g).join("\n") + "\n-----END CERTIFICATE-----\n",
    };
}
// A local TLS reverse proxy leaves redirect status, Location, Set-Cookie,
// Origin, CSP and the request body untouched. The approved callback is also
// served locally: no synthetic authorization code leaves the test machine.
export async function startBrowserHttpsFixture(t, upstreamPort, origin, callback) {
    const red = new URL(origin), target = new URL(callback);
    const server = https.createServer(testTlsCredentials(), (req, res) => {
        const host = req.headers.host;
        const path = req.url ?? "/";
        if (host === target.host && path.split("?", 1)[0] === target.pathname && req.method === "GET") {
            res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" }).end("Synthetic callback");
            return;
        }
        if (host !== red.host || !path.startsWith("/") || path.startsWith("//")) {
            res.writeHead(404).end();
            return;
        }
        const upstream = http.request({
            hostname: "127.0.0.1", port: upstreamPort, path, method: req.method, headers: req.headers,
        }, response => {
            res.writeHead(response.statusCode, response.rawHeaders);
            response.pipe(res);
        });
        upstream.on("error", () => {
            if (!res.headersSent)
                res.writeHead(502);
            res.end();
        });
        req.on("aborted", () => upstream.destroy());
        res.on("close", () => { if (!res.writableEnded)
            upstream.destroy(); });
        req.pipe(upstream);
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    t.after(() => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
    }));
    const { port } = server.address();
    return {
        browserArgs: [
            "--no-proxy-server",
            `--host-resolver-rules=MAP ${red.hostname} 127.0.0.1:${port}, MAP ${target.hostname} 127.0.0.1:${port}, MAP * ~NOTFOUND`,
        ],
    };
}
