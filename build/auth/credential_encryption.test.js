import assert from "node:assert/strict";
import test from "node:test";
import { encryptCredentialSecret, decryptCredentialSecret } from "./credential_encryption.js";
function syntheticKey(t) {
    const names = ["RED_CONNECT_ENCRYPTION_KEY", "RED_CONNECT_COSMOS_CONNECTION_STRING"];
    const previous = names.map((name) => process.env[name]);
    t.after(() => names.forEach((name, index) => {
        if (previous[index] === undefined)
            delete process.env[name];
        else
            process.env[name] = previous[index];
    }));
    process.env.RED_CONNECT_ENCRYPTION_KEY = "unit-test-only-encryption-key";
    delete process.env.RED_CONNECT_COSMOS_CONNECTION_STRING;
}
test("encrypted credentials round trip Unicode without exposing the supplied secret", (t) => {
    syntheticKey(t);
    const secret = "synthetic-credential-£-秘密";
    const encrypted = encryptCredentialSecret(secret);
    assert.equal(encrypted.includes(secret), false);
    assert.equal(decryptCredentialSecret(encrypted), secret);
});
test("encrypted credentials reject a different key and independently corrupted IV, body and tag", (t) => {
    syntheticKey(t);
    const encrypted = encryptCredentialSecret("synthetic-credential");
    process.env.RED_CONNECT_ENCRYPTION_KEY = "different-unit-test-key";
    assert.throws(() => decryptCredentialSecret(encrypted));
    process.env.RED_CONNECT_ENCRYPTION_KEY = "unit-test-only-encryption-key";
    for (let index = 0; index < 3; index++) {
        const parts = encrypted.split(".");
        const bytes = Buffer.from(parts[index], "base64");
        bytes[0] = bytes[0] ^ 1;
        parts[index] = bytes.toString("base64");
        assert.throws(() => decryptCredentialSecret(parts.join(".")));
    }
    assert.equal(decryptCredentialSecret(encrypted), "synthetic-credential");
});
test("persistent credential encryption fails closed without key material or with truncated storage", (t) => {
    syntheticKey(t);
    for (const invalid of ["", "one-part", "a.b", "a..c"]) {
        assert.throws(() => decryptCredentialSecret(invalid), /valid encrypted format/);
    }
    delete process.env.RED_CONNECT_ENCRYPTION_KEY;
    assert.throws(() => encryptCredentialSecret("synthetic-credential"), /required/);
    assert.throws(() => decryptCredentialSecret("a.b.c"), /required/);
});
