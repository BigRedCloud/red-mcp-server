import assert from "node:assert/strict";
import test from "node:test";
import { CosmosClient } from "@azure/cosmos";
import { ManagedIdentityCredential } from "@azure/identity";
import { getSecurityStorageConfiguration, StorageStartupError } from "./connection_storage_config.js";
import { checkSecurityStorageReadiness, getConnectionStore, initializeSecurityStorageForStartup } from "./connection_store.js";
import { CosmosConnectionStore } from "./cosmos_connection_store.js";
import { encryptCredentialSecret } from "./credential_encryption.js";
const endpoint = "https://synthetic-red.documents.azure.com";
const production = {
    BRC_DEPLOYMENT_ENV: "production",
    RED_CONNECT_CONNECTION_STORE: "cosmos",
    RED_CONNECT_COSMOS_ENDPOINT: endpoint,
    RED_CONNECT_COSMOS_DATABASE: "red-production",
    RED_CONNECT_COSMOS_CONTAINER: "connections",
    RED_CONNECT_ENCRYPTION_KEY: "ab".repeat(32),
};
function isReason(reason) {
    return (error) => error instanceof StorageStartupError && error.reason === reason;
}
test("production requires explicit managed-identity Cosmos settings and an independent encryption key", () => {
    const cases = [
        [{ RED_CONNECT_CONNECTION_STORE: undefined }, "production_cosmos_required"],
        [{ RED_CONNECT_CONNECTION_STORE: "memory" }, "production_cosmos_required"],
        [{ RED_CONNECT_CONNECTION_STORE: "azure-table" }, "production_cosmos_required"],
        [{ RED_CONNECT_CONNECTION_STORE: "cosmso" }, "storage_selection_invalid"],
        [{ RED_CONNECT_COSMOS_ENDPOINT: undefined }, "cosmos_endpoint_missing"],
        [{ RED_CONNECT_COSMOS_ENDPOINT: "http://synthetic-red.documents.azure.com" }, "cosmos_endpoint_invalid"],
        [{ RED_CONNECT_COSMOS_ENDPOINT: "https://lookalike.invalid" }, "cosmos_endpoint_invalid"],
        [{ RED_CONNECT_COSMOS_ENDPOINT: endpoint + "?secret=fixture" }, "cosmos_endpoint_invalid"],
        [{ RED_CONNECT_COSMOS_DATABASE: undefined }, "cosmos_target_missing_or_invalid"],
        [{ RED_CONNECT_COSMOS_CONTAINER: "not/an/id" }, "cosmos_target_missing_or_invalid"],
        [{ RED_CONNECT_ENCRYPTION_KEY: undefined }, "encryption_key_missing_or_invalid"],
        [{ RED_CONNECT_ENCRYPTION_KEY: "test-placeholder" }, "encryption_key_missing_or_invalid"],
        [{ RED_CONNECT_COSMOS_CONNECTION_STRING: "synthetic-legacy-setting" }, "cosmos_connection_string_forbidden"],
    ];
    for (const [changes, reason] of cases) {
        assert.throws(() => getSecurityStorageConfiguration({ ...production, ...changes }), isReason(reason));
    }
    assert.deepEqual(getSecurityStorageConfiguration(production), {
        backend: "cosmos_managed_identity", endpoint, database: "red-production", container: "connections",
    });
});
test("local memory remains available and an Azure production slot cannot select staging memory", () => {
    assert.deepEqual(getSecurityStorageConfiguration({ NODE_ENV: "test" }), { backend: "memory" });
    assert.throws(() => getSecurityStorageConfiguration({ RED_CONNECT_CONNECTION_STORE: "invalid" }), isReason("storage_selection_invalid"));
    const staging = { NODE_ENV: "production", BRC_DEPLOYMENT_ENV: "staging", RED_CONNECT_CONNECTION_STORE: "memory",
        WEBSITE_HOSTNAME: "brc-live-mcp-app-staging.azurewebsites.net",
        WEBSITE_DEFAULT_HOSTNAME: "brc-live-mcp-app-staging.azurewebsites.net" };
    assert.deepEqual(getSecurityStorageConfiguration(staging), { backend: "memory" });
    assert.throws(() => getSecurityStorageConfiguration({ ...staging, WEBSITE_SLOT_NAME: "production" }), isReason("production_cosmos_required"));
    assert.throws(() => getSecurityStorageConfiguration({ ...staging, WEBSITE_DEFAULT_HOSTNAME: undefined }), isReason("production_cosmos_required"));
});
test("production encryption cannot use a Cosmos connection string as key material", t => {
    const saved = process.env;
    process.env = { ...saved, BRC_DEPLOYMENT_ENV: "production", RED_CONNECT_ENCRYPTION_KEY: "",
        RED_CONNECT_COSMOS_CONNECTION_STRING: "synthetic-legacy-setting" };
    t.after(() => { process.env = saved; });
    assert.throws(() => encryptCredentialSecret("synthetic-value"), /Independent RED credential encryption key required/);
});
test("managed identity opens the existing container and checks access using an expiring probe", async (t) => {
    const actions = [];
    let probePartition = "";
    let ttl = -1;
    let denyUpsert = false;
    t.mock.method(ManagedIdentityCredential.prototype, "getToken", () => {
        throw new Error("No live token request is permitted in this fixture.");
    });
    t.mock.method(CosmosClient.prototype, "database", function (db) {
        const options = this
            .clientContext.cosmosClientOptions;
        assert.equal(options.endpoint, endpoint);
        assert.ok(options.aadCredentials instanceof ManagedIdentityCredential);
        assert.equal(options.key, undefined);
        assert.equal(db, "red-production");
        t.mock.method(this.databases, "createIfNotExists", () => assert.fail("runtime resource creation"));
        return {
            container(name) {
                assert.equal(name, "connections");
                return {
                    async read() { actions.push("metadata"); return { resource: { id: name, partitionKey: { paths: ["/pk"] }, defaultTtl: ttl } }; },
                    items: {
                        query() { return { async fetchAll() { actions.push("query"); return { resources: [] }; } }; },
                        async create(item) {
                            assert.equal(item.id, "readiness");
                            assert.match(item.pk, /^redStorageProbe:/);
                            assert.equal(item.ttl, 60);
                            probePartition = item.pk;
                            actions.push("create");
                        },
                        async upsert(item) {
                            assert.equal(item.id, "readiness");
                            assert.equal(item.pk, probePartition);
                            assert.equal(item.type, "redStorageProbe");
                            assert.equal(item.ttl, 60);
                            actions.push("upsert");
                            if (denyUpsert)
                                throw Object.assign(new Error("synthetic upsert denial"), { code: 403 });
                        },
                    },
                    item(id, pk) {
                        assert.equal(id, "readiness");
                        assert.equal(pk, probePartition);
                        return {
                            async read() { actions.push("read"); return { resource: { id, pk } }; },
                            async replace() { actions.push("replace"); },
                            async delete() { actions.push("delete"); },
                        };
                    },
                };
            },
        };
    });
    const store = new CosmosConnectionStore({ endpoint }, "red-production", "connections");
    await store.initialize();
    const startupActions = ["metadata", "query", "create", "read", "replace", "upsert", "delete"];
    assert.deepEqual(actions, startupActions);
    await store.checkReadiness();
    assert.deepEqual(actions.slice(-2), ["metadata", "query"]);
    ttl = 60;
    await assert.rejects(store.checkReadiness(), isReason("cosmos_container_schema_invalid"));
    await assert.rejects(new CosmosConnectionStore({ endpoint }, "red-production", "connections").initialize(), isReason("cosmos_container_schema_invalid"));
    await t.test("upsert denial prevents initialization and still deletes the probe", async () => {
        ttl = -1;
        denyUpsert = true;
        actions.length = 0;
        const deniedStore = new CosmosConnectionStore({ endpoint }, "red-production", "connections");
        await assert.rejects(deniedStore.initialize(), isReason("cosmos_access_denied"));
        assert.deepEqual(actions, startupActions);
        await assert.rejects(deniedStore.checkReadiness(), /has not been initialized/);
    });
});
test("startup fails closed on Cosmos permission and connection failures", async (t) => {
    let status = 403;
    t.mock.method(CosmosClient.prototype, "database", () => ({
        container: () => ({ read: async () => { throw Object.assign(new Error("synthetic-private-sdk-detail"), { code: status }); } }),
    }));
    const store = new CosmosConnectionStore({ endpoint }, "red-production", "connections");
    await assert.rejects(store.initialize(), isReason("cosmos_access_denied"));
    status = 404;
    await assert.rejects(store.initialize(), isReason("cosmos_target_not_found"));
    status = 503;
    await assert.rejects(store.initialize(), isReason("cosmos_initialization_failed"));
    const saved = process.env;
    process.env = { ...saved, ...production };
    t.after(() => { process.env = saved; });
    const startup = await initializeSecurityStorageForStartup();
    assert.deepEqual(startup, { backend: "cosmos_managed_identity", readiness: "unavailable", reason: "cosmos_initialization_failed" });
    assert.equal(getConnectionStore().getStoreType(), "cosmos");
    await assert.rejects(checkSecurityStorageReadiness(), isReason("cosmos_initialization_failed"));
});
