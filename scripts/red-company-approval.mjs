import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

try {
  const { approvalSecret, tenantId, objectId, companyName, apiKey } = JSON.parse(readFileSync(0, "utf8"));
  const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  if (typeof tenantId !== "string" || !guid.test(tenantId) ||
      typeof objectId !== "string" || !guid.test(objectId) ||
      typeof approvalSecret !== "string" || !/^[0-9a-f]{64}$/.test(approvalSecret)) {
    throw new Error();
  }
  const name = typeof companyName === "string" ? companyName.trim() : "";
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!name || name.length > 200 || !key || key.length > 4096) throw new Error();
  const owner = createHash("sha256").update(tenantId.toLowerCase() + ":" + objectId.toLowerCase()).digest("hex");
  const fingerprint = createHmac("sha256", Buffer.from(approvalSecret, "hex"))
    .update(JSON.stringify([owner, name.toLowerCase(), key])).digest("hex");
  process.stdout.write(JSON.stringify({ owner, companyName: name, fingerprint }));
} catch {
  process.stderr.write("Invalid Microsoft identity, approval secret, company name or API key.\n");
  process.exitCode = 1;
}
