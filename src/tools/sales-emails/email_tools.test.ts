import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import { runWithSessionKeyStore } from "../../shared.js";
import { registerEmailTools } from "./email_tools.js";

type Args = Record<string, unknown>;
type Handler = (args: Args) => Promise<unknown>;
const tools = new Map<string, { schema: z.ZodObject<any>; handler: Handler }>();
registerEmailTools({ tool(name: string, _description: string, schema: Record<string, z.ZodType>, handler: Handler) {
  tools.set(name, { schema: z.object(schema), handler });
} } as never);

const kinds = [
  ["brc_send_sales_invoice_email", "salesInvoiceId", "/v1/email/sendSalesInvoice"],
  ["brc_send_quote_email", "quoteId", "/v1/email/sendQuote"],
  ["brc_send_email_statement", "customerId", "/v1/email/sendEmailStatement"],
] as const;

function fixture(t: TestContext, customer: unknown = { email: "customer@example.test" }, options: { statementSettings?: Args; postStatus?: number } = {}) {
  const calls: { path: string; method: string; body?: unknown }[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.replace(/^\/api/, "");
    const method = init?.method ?? "GET";
    calls.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (method === "POST" && kinds.some((kind) => kind[2] === path)) return new Response(JSON.stringify({ status: "synthetic" }), { status: options.postStatus ?? 200 });
    if (path === "/v1/companySetupConfig/getCompanyOptions") return new Response(JSON.stringify(options.statementSettings ?? { defaultDebtorStatementMinimumBalance: 10 }));
    if (path === "/v1/salesInvoices/42") return new Response(JSON.stringify({ customerId: 7 }));
    if (path === "/v1/quotes/42") return new Response(JSON.stringify({ customerOwnerId: 7 }));
    if (path === "/v1/customers/7" || path === "/v1/customers/42") return new Response(JSON.stringify(customer));
    throw new Error(`Unexpected mocked request: ${method} ${path}`);
  });
  const store = new Map([["email company", { companyName: "Email company", apiKey: "synthetic-only-key", expiresAt: Number.MAX_SAFE_INTEGER }]]);
  const invoke = (name: string, args: Args) => {
    const tool = tools.get(name)!;
    return runWithSessionKeyStore(store, () => tool.handler(tool.schema.parse({ companyName: "Email company", ...args })));
  };
  return { calls, invoke, posts: () => calls.filter((call) => call.method === "POST") };
}

function responseBody(result: unknown): Args {
  return JSON.parse((result as { content: { text: string }[] }).content[0]!.text);
}

for (const [tool, idField, path] of kinds) {
  test(`${tool}: create approval cannot send; send approval emits only the intended document payload`, async (t) => {
    const f = fixture(t);
    // Unknown/session fields are stripped by the public tool schema.
    const args = { [idField]: 42, toAddress: " recipient@example.test ", messageBody: "Supplied message", confirmWrite: true, connectionRef: "internal-only", routeToken: "internal-only", presentation: { title: "Preview" } };
    const preview = await f.invoke(tool, args);
    assert.match(JSON.stringify(preview), /not sent yet/);
    assert.equal(f.posts().length, 0);
    await f.invoke(tool, { ...args, confirmSend: true });
    assert.deepEqual(f.posts(), [{ path, method: "POST", body: {
      [idField]: 42, toAddress: "recipient@example.test", messageBody: "Supplied message",
      ...(idField === "customerId" ? { minBalance: 10 } : {}),
    } }]);
    assert.equal(f.calls.some((call) => /customers|salesInvoices|quotes/.test(call.path)), false);
  });

  test(`${tool}: absent customer email stops even a confirmed send; customer lookup determines recipient`, async (t) => {
    const f = fixture(t, { email: " " });
    const result = responseBody(await f.invoke(tool, { [idField]: 42, confirmSend: true }));
    assert.equal(result.status, "recipient_email_required");
    assert.equal(f.posts().length, 0);
    const paths = f.calls.filter((call) => call.path !== "/v1/companySetupConfig/getCompanyOptions").map((call) => call.path);
    assert.deepEqual(paths, idField === "salesInvoiceId" ? ["/v1/salesInvoices/42", "/v1/customers/7"] : idField === "quoteId" ? ["/v1/quotes/42", "/v1/customers/7"] : ["/v1/customers/42"]);
  });
}

test("multiple email recipients require a mode and BCC mode sends one explicit payload", async (t) => {
  const f = fixture(t);
  const args = { quoteId: 42, toAddress: "first@example.test", toAddresses: [" first@example.test ", "second@example.test", " "], bccAddresses: ["copy@example.test"], confirmSend: true };
  await f.invoke("brc_send_quote_email", args);
  assert.equal(f.posts().length, 0);
  await f.invoke("brc_send_quote_email", { ...args, sendMode: "single_with_bcc" });
  assert.deepEqual(f.posts()[0]!.body, { quoteId: 42, toAddress: "first@example.test", bccAddresses: ["second@example.test", "copy@example.test"] });
  assert.equal(f.posts().length, 1);
});

test("separate email mode deduplicates recipients and does not disclose other recipients or BCC", async (t) => {
  const f = fixture(t);
  const args = { salesInvoiceId: 42, toAddresses: ["a@example.test", "b@example.test", "a@example.test"], sendMode: "separate", bccAddresses: ["copy@example.test"], fromAddress: "sender@example.test", messageBody: "Supplied message" };
  await f.invoke("brc_send_sales_invoice_email", args);
  assert.equal(f.posts().length, 0);
  await f.invoke("brc_send_sales_invoice_email", { ...args, confirmSend: true });
  assert.deepEqual(f.posts().map((call) => call.body), ["a@example.test", "b@example.test"].map((toAddress) => ({ salesInvoiceId: 42, toAddress, fromAddress: "sender@example.test", messageBody: "Supplied message", bccAddresses: [] })));
});

test("statement fields retain explicit zero and supplied periods instead of using company defaults", async (t) => {
  const f = fixture(t);
  await f.invoke("brc_send_email_statement", { customerId: 42, toAddress: "a@example.test", minBalance: 0, fromPeriod: "2026-01-01", toPeriod: "2026-10-08", confirmSend: true });
  assert.deepEqual(f.posts()[0]!.body, { customerId: 42, toAddress: "a@example.test", minBalance: 0, fromPeriod: "2026-01-01T00:00:00", toPeriod: "2026-10-08T00:00:00" });
});

test("confirmed sends without an override use only the customer email resolved by RED", async (t) => {
  const f = fixture(t, { email: " customer@example.test " });
  for (const [tool, idField] of kinds) {
    await f.invoke(tool, { [idField]: 42, confirmSend: true });
    assert.deepEqual(f.posts().at(-1)!.body, { [idField]: 42, toAddress: "customer@example.test", ...(idField === "customerId" ? { minBalance: 10 } : {}) });
  }
});

test("unknown statement minimum balance stops before POST until a numeric value is supplied", async (t) => {
  const f = fixture(t, {}, { statementSettings: {} });
  const args = { customerId: 42, toAddress: "a@example.test", confirmSend: true };
  await assert.rejects(() => f.invoke("brc_send_email_statement", args), /minimum balance/);
  assert.equal(f.posts().length, 0);
  await f.invoke("brc_send_email_statement", { ...args, minBalance: 0 });
  assert.equal(f.posts().length, 1);
});

test("separate sends propagate a mocked POST failure and do not continue sending", async (t) => {
  const f = fixture(t, {}, { postStatus: 500 });
  await assert.rejects(() => f.invoke("brc_send_quote_email", { quoteId: 42, toAddresses: ["a@example.test", "b@example.test"], sendMode: "separate", confirmSend: true }), /500/);
  assert.equal(f.posts().length, 1);
  assert.equal((f.posts()[0]!.body as Args).toAddress, "a@example.test");
});
