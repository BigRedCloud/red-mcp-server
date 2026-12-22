import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createBrcMcpServer } from "../../server.js";
import { createFilteredServer } from "../../register_all_tools.js";
import { registerSalesEntryInvoiceTools } from "./sales_entry_inv_tools.js";
async function fixture(rejectDelete = false) {
    const calls = [];
    const server = createBrcMcpServer();
    registerSalesEntryInvoiceTools(createFilteredServer(server), {
        brcFetch: (async (_company, path) => {
            calls.push({ method: "GET", path });
            return { id: 42, timestamp: "test+/=" };
        }),
        brcJsonRequest: (async (_company, method, path) => {
            calls.push({ method, path });
            if (rejectDelete)
                throw new Error("Synthetic BRC rejection");
            return {};
        }),
    });
    const client = new Client({ name: "invoice-delete-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    const invoke = async (args) => {
        const result = await client.callTool({ name: "brc_delete_sales_invoice", arguments: { companyName: "Synthetic company", id: 42, ...args } });
        const content = result.content;
        return { result, body: JSON.parse(content[0].text) };
    };
    return { calls, client, invoke, close: async () => { await client.close(); await server.close(); } };
}
test("registered invoice delete previews without calling BRC; confirmWrite executes with timestamp", async () => {
    const f = await fixture();
    try {
        const preview = await f.invoke({});
        assert.equal(preview.body.status ?? preview.body.error, "confirmation_required");
        assert.equal(preview.body.confirmationField, "confirmWrite");
        assert.deepEqual(f.calls, []);
        const posted = await f.invoke({ confirmWrite: true });
        assert.equal(posted.body.deleted, true);
        assert.deepEqual(f.calls, [
            { method: "GET", path: "/v1/salesInvoices/42" },
            { method: "DELETE", path: "/v1/salesInvoices/42?timestamp=test%2B%2F%3D" },
        ]);
        assert.equal((await f.invoke({ confirmWrite: true })).body.error, "preview_required");
    }
    finally {
        await f.close();
    }
});
test("registered invoice delete retains legacy confirmation and destructive metadata", async () => {
    const f = await fixture();
    try {
        const tool = (await f.client.listTools()).tools.find(t => t.name === "brc_delete_sales_invoice");
        assert.equal(tool.annotations?.destructiveHint, true);
        assert.match(tool.description, /Deletes or removes.*explicit confirmation.*concurrency timestamp/);
        assert.match(tool.description, /confirmDelete is a legacy compatibility alias/);
        assert.equal(Object.hasOwn(tool.inputSchema.properties ?? {}, "routeToken"), false);
        await f.invoke({});
        assert.equal((await f.invoke({ confirmDelete: true })).body.deleted, true);
    }
    finally {
        await f.close();
    }
});
test("registered invoice delete rejects confirmation after the record ID changes", async () => {
    const f = await fixture();
    try {
        assert.equal((await f.invoke({})).body.status, "confirmation_required");
        assert.equal((await f.invoke({ id: 43, confirmWrite: true })).body.error, "preview_required");
        assert.deepEqual(f.calls, []);
    }
    finally {
        await f.close();
    }
});
test("BRC deletion rejection is distinct from missing confirmation", async () => {
    const f = await fixture(true);
    try {
        await f.invoke({});
        const rejected = await f.invoke({ confirmWrite: true });
        assert.equal(rejected.body.error, "request_failed");
        assert.doesNotMatch(JSON.stringify(rejected.result), /Synthetic BRC rejection/);
        assert.equal(f.calls.filter(c => c.method === "DELETE").length, 1);
    }
    finally {
        await f.close();
    }
});
