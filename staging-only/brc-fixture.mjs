const companies = new Map([
  ["test-only-a", { companyId: 91001, name: "RED Staging Microsoft" }],
  ["test-only-onboarding-key", { companyId: 91002, name: "RED Staging Onboarding" }],
].map(([key, company]) => ["Basic " + Buffer.from(key + ":").toString("base64"), company]));

export function serveBrcFixture(path, init) {
  if ((init.method ?? "GET").toUpperCase() !== "GET") {
    return Response.json({ error: "Fixture is read-only." }, { status: 405 });
  }
  const company = companies.get(new Headers(init.headers).get("authorization"));
  if (!company) return Response.json({ error: "Unknown fixture credential." }, { status: 401 });
  const route = path.split("?", 1)[0];
  const customer = { id: 1, code: "SYN-001", name: company.name + " Customer", companyId: company.companyId };
  if (route === "/v1/customers") return Response.json({ Items: [customer], Count: 1 });
  if (route === "/v1/customers/1") return Response.json(customer);
  if (route === "/v1/companySetupConfig/getFinancialYear") {
    return Response.json({ yearStart: "2026-01-01", yearEnd: "2026-12-31" });
  }
  return Response.json({ error: "Unsupported fixture route." }, { status: 404 });
}
