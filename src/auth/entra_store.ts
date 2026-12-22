import { auditCompanyAuthorization, auditOwnerPseudonym } from "../telemetry/company_authorization.js";
import { decryptCredentialSecret, encryptCredentialSecret } from "./credential_encryption.js";
import { approvedCompany, currentCompanyApproval } from "./company_onboarding.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { encodeStoredApiKey } from "./credential_secret.js";
import type { CompanyCredentialInput, StoredCompanyCredential } from "./connection_store_types.js";
import { RedOAuthStore, type OAuthRecord } from "./red_oauth_store.js";
import { StagingEmailVerificationStore } from "./staging_email_verification.js";
import { newEmailPreviewDiagnostic, recordEmailPreviewDiagnostic, recordEmailPreviewSpan, recordEmailPreviewStoreSpan, type EmailPreviewComparison,
  type EmailPreviewDiagnostic, type EmailPreviewDiagnosticLocator } from "../telemetry/email_preview.js";

export type EntraOwner = { tenantId: string; objectId: string; method?: "verified_onboarding"; clientId?: string };
export type CompanyGenerations = { connectionId: string; expiresAt: number; entries: [string, string][] };
export type SsoRecord = {
  pk: string; id: string; type: string; connectionId: string;
  ownerKey: string; expiresAt?: number; used?: boolean; ttl: number;
  credential?: StoredCompanyCredential; _etag?: string;
  _ts?: number;
  companyRetentionExpiresAt?: number;
  oauth?: OAuthRecord;
  clientId?: string;
  companyGenerations?: CompanyGenerations;
  disconnectedGeneration?: string;
  requestCount?: number;
  stagingEmail?: { mailbox: string; encryptedEmail: string; digest?: string };
  auditIdentity?: { encryptedAccount: string; firstSignInAt: number; lastSignInAt: number };
  writePreview?: { previewedAt: number; requestBinding?: string; fingerprint?: string; inputFingerprint?: string; encryptedDelivery?: string };
  emailPreviewComparison?: EmailPreviewComparison;
};
/** create and replace return false only on a conflict / failed precondition. */
export interface SsoBackend {
  read(pk: string, id: string, signal?: AbortSignal): Promise<SsoRecord | null>;
  create(record: SsoRecord): Promise<boolean>;
  replace(record: SsoRecord, etag: string, signal?: AbortSignal): Promise<boolean>;
  remove(pk: string, id: string, etag: string): Promise<boolean>;
  list(pk: string, signal?: AbortSignal): Promise<SsoRecord[]>;
}
export class InvitationRateError extends Error {
  constructor() { super("Please wait before requesting another connection."); }
}
export const SSO_LINK_TTL_MS = 10 * 60_000;
// Keep a generation visible for longer than any outstanding browser form or invitation.
const companyGenerationTtl = SSO_LINK_TTL_MS / 1000 + 60;
export const isPendingRequestHandle = (value: unknown): value is string =>
  typeof value === "string" && /^req_[A-Za-z0-9_-]{43}$/.test(value);
export function ownerKey(owner: EntraOwner): string {
  const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!guid.test(owner.tenantId) || !guid.test(owner.objectId)) throw new Error("Invalid owner identity.");
  const namespace = owner.method === "verified_onboarding" ? "verified-onboarding:" : "";
  return createHash("sha256").update(`${namespace}${owner.tenantId.toLowerCase()}:${owner.objectId.toLowerCase()}`).digest("hex");
}
const linkId = (token: string) => `link:${createHash("sha256").update(token).digest("hex")}`;
const companyId = (name: string) => `company:${createHash("sha256").update(name.trim().toLowerCase()).digest("hex")}`;
const managementSnapshotId = (state: string) => `company-management:${createHash("sha256").update(state).digest("hex")}`;
const companyGeneration = (record: SsoRecord) => record.disconnectedGeneration ??
  record.credential?.authorizationId ?? (record.credential && record._etag ? `legacy:${record._etag}` : undefined);
const belongsToOwner = (doc: SsoRecord, owner: SsoRecord) =>
  doc.pk === owner.pk && doc.ownerKey === owner.ownerKey && doc.connectionId === owner.connectionId;

/** Separate namespace: legacy session/ref lookup cannot address these records. */
export class EntraConnectionStore {
  readonly redOAuth: RedOAuthStore;
  readonly stagingEmailVerification: StagingEmailVerificationStore;
  constructor(private backend: SsoBackend, private now = Date.now) {
    this.redOAuth = new RedOAuthStore(backend, now);
    this.stagingEmailVerification = new StagingEmailVerificationStore(backend, now);
  }
  async saveWritePreview(key: string, preview: NonNullable<SsoRecord["writePreview"]>, expiresAt: number) {
    const pk = `redWrite:${key}`;
    for (let attempt = 0; attempt < 5; attempt++) {
      const previous = await this.backend.read(pk, "preview");
      const record: SsoRecord = { pk, id: "preview", type: "redWritePreview", connectionId: "", ownerKey: "",
        expiresAt, ttl: Math.max(1, Math.ceil((expiresAt - this.now()) / 1000)), writePreview: preview };
      if (previous?._etag ? await this.backend.replace(record, previous._etag) : await this.backend.create(record)) return;
    }
    throw new Error("RED could not record the write preview.");
  }

  private async currentWritePreview(key: string, diagnostic?: EmailPreviewDiagnostic) {
    const record = await this.backend.read(`redWrite:${key}`, "preview");
    if (diagnostic && record) {
      diagnostic.recordFound = true;
      diagnostic.expired = record.expiresAt === undefined ? "unavailable" : record.expiresAt <= this.now();
      diagnostic.result = diagnostic.expired === true ? "expired" : record.used ? "already_consumed" : "record_invalid";
    }
    if (record?.type !== "redWritePreview" || !record._etag || !record.writePreview ||
        record.used || !record.expiresAt || record.expiresAt <= this.now()) return;
    return { record, etag: record._etag, preview: record.writePreview };
  }

  async hasWritePreview(key: string, inputFingerprint: string) {
    return (await this.currentWritePreview(key))?.preview.inputFingerprint === inputFingerprint;
  }

  async consumeWritePreview(key: string, proof?: { binding: string; issuedAt: number; expiresAt: number }, fingerprint?: string) {
    return Boolean(await this.takeWritePreview(key, proof, fingerprint));
  }

  async cancelWritePreview(key: string, inputFingerprint: string) {
    const current = await this.currentWritePreview(key);
    if (!current || current.preview.inputFingerprint !== inputFingerprint) return false;
    return this.backend.replace({ ...current.record, used: true }, current.etag);
  }

  async saveEmailPreviewComparison(locator: EmailPreviewDiagnosticLocator, slot: string, fingerprint: string, previewExpiresAt: number) {
    try {
      const expiresAt = previewExpiresAt + 5 * 60_000;
      await this.backend.create({
        pk: `redEmailDiagnostic:${locator.key}`, id: "comparison", type: "redWriteEmailDiagnostic",
        connectionId: "", ownerKey: "", expiresAt, ttl: Math.max(1, Math.ceil((expiresAt - this.now()) / 1000)),
        emailPreviewComparison: { scope: locator.scope, slot, fingerprint, previewExpiresAt },
      });
    } catch { /* The authoritative preview was already saved. */ }
  }

  async consumeEmailPreview(key: string, proof: { binding: string; issuedAt: number; expiresAt: number } | undefined,
    fingerprint: string, locator?: EmailPreviewDiagnosticLocator, storeKind?: string) {
    if (!locator) {
      if (storeKind) recordEmailPreviewSpan("unavailable", "diagnostic_locator_unavailable", "store", storeKind);
      const delivery = (await this.takeWritePreview(key, proof, fingerprint))?.encryptedDelivery;
      if (storeKind) recordEmailPreviewSpan(delivery ? "consumed" : "rejected", "diagnostic_locator_unavailable", "store", storeKind);
      return delivery;
    }
    const diagnostic = newEmailPreviewDiagnostic();
    const checkedAt = this.now();
    try {
      const delivery = (await this.takeWritePreview(key, proof, fingerprint, diagnostic))?.encryptedDelivery;
      if (!delivery && diagnostic.atomicConsumeSucceeded) diagnostic.result = "delivery_missing";
      return delivery;
    } catch (error) {
      diagnostic.result = "store_error";
      throw error;
    } finally {
      try {
        const sidecar = await this.backend.read(`redEmailDiagnostic:${locator.key}`, "comparison");
        const comparison = sidecar?.emailPreviewComparison;
        if (comparison && sidecar.expiresAt && sidecar.expiresAt > this.now()) {
          diagnostic.ownerMatch = comparison.scope.owner === locator.scope.owner;
          diagnostic.oauthResourceMatch = comparison.scope.resource === locator.scope.resource;
          diagnostic.transportSessionMatch = comparison.scope.session === locator.scope.session;
          diagnostic.companyConnectionBindingMatch = comparison.scope.connection === locator.scope.connection;
          diagnostic.normalizedCompanyMatch = comparison.scope.company === locator.scope.company;
          if (diagnostic.fingerprintMatch === "unavailable") diagnostic.fingerprintMatch = comparison.fingerprint === fingerprint;
          diagnostic.expired = comparison.previewExpiresAt <= checkedAt;
          if (diagnostic.atomicConsumeSucceeded) {
            diagnostic.superseded = false;
          } else {
            const latest = await this.backend.read(`redWrite:${comparison.slot}`, "preview");
            if (latest?.writePreview?.fingerprint) diagnostic.superseded = latest.writePreview.fingerprint !== comparison.fingerprint;
          }
        }
      } catch { /* Comparison storage never authorizes or blocks consumption. */ }
      recordEmailPreviewStoreSpan(diagnostic, storeKind);
      recordEmailPreviewDiagnostic(diagnostic);
    }
  }

  private async takeWritePreview(key: string, proof?: { binding: string; issuedAt: number; expiresAt: number },
    fingerprint?: string, diagnostic?: EmailPreviewDiagnostic) {
    const result = await this.currentWritePreview(key, diagnostic);
    if (!result) return;
    if (diagnostic) diagnostic.fingerprintMatch = result.preview.fingerprint === fingerprint;
    if (result.preview.fingerprint !== fingerprint) {
      if (diagnostic) diagnostic.result = "fingerprint_mismatch";
      return;
    }
    const { record, etag, preview } = result;
    const now = this.now();
    if (proof) {
      if (diagnostic) { diagnostic.proof = "failed"; diagnostic.result = "proof_timing_invalid"; }
      if (proof.expiresAt <= now || proof.issuedAt < preview.previewedAt) return;
      if (diagnostic) diagnostic.result = "proof_replayed";
      if (!await this.backend.create({ pk: `redWriteProof:${proof.binding}`, id: "used", type: "redWriteProof",
        connectionId: "", ownerKey: "", expiresAt: proof.expiresAt, ttl: Math.ceil((proof.expiresAt - now) / 1000) })) return;
      if (diagnostic) diagnostic.proof = "passed";
    } else if (preview.requestBinding) {
      if (diagnostic) { diagnostic.proof = "failed"; diagnostic.result = "proof_missing"; }
      return;
    } else if (diagnostic) diagnostic.proof = "not_applicable";
    if (diagnostic) { diagnostic.atomicConsumeAttempted = true; diagnostic.result = "atomic_conflict"; }
    if (await this.backend.replace({ ...record, used: true, writePreview: { ...preview, encryptedDelivery: undefined } }, etag)) {
      if (diagnostic) { diagnostic.atomicConsumeSucceeded = true; diagnostic.result = "consumed"; }
      return preview;
    }
  }
  private async owner(owner: EntraOwner, create = false, signal?: AbortSignal): Promise<SsoRecord | null> {
    const key = ownerKey(owner), pk = `entra:${key}`;
    let record = await this.backend.read(pk, "owner", signal);
    if (!record && create) {
      const candidate: SsoRecord = { pk, id: "owner", type: "entraOwner", ownerKey: key, connectionId: randomUUID(), ttl: -1 };
      await this.backend.create(candidate); // Cosmos (pk,id) uniqueness arbitrates races.
      record = await this.backend.read(pk, "owner");
    }
    if (record && (record.ownerKey !== key || record.type !== "entraOwner")) throw new Error("Owner access denied.");
    return record;
  }
  async createLink(owner: EntraOwner): Promise<string> {
    const record = await this.owner(owner, true);
    if (!record) throw new Error("Connection unavailable.");
    const token = randomBytes(32).toString("base64url");
    const created = await this.backend.create({ ...record, _etag: undefined, id: linkId(token), type: "entraLink", used: false, expiresAt: this.now() + SSO_LINK_TTL_MS, ttl: SSO_LINK_TTL_MS / 1000 });
    if (!created) throw new Error("Connection unavailable.");
    return token;
  }
  async checkLink(owner: EntraOwner, token: string, consume = false): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
    const record = await this.owner(owner);
    if (!record) return false;
    const link = await this.backend.read(record.pk, linkId(token));
    if (!link || link.type !== "entraLink" || link.ownerKey !== record.ownerKey || link.connectionId !== record.connectionId || link.used || !link.expiresAt || link.expiresAt <= this.now()) return false;
    if (!consume) return true;
    return this.backend.replace({ ...link, used: true }, link._etag!);
  }
  /** Public locator only. Authorization always requires the verified owner. */
  async createPendingRequest(owner: EntraOwner): Promise<string> {
    if (!owner.clientId) throw new Error("Verified Copilot client required.");
    const record = await this.owner(owner, true);
    if (!record) throw new Error("Connection unavailable.");
    await this.consumeInvitationBudget(record);
    const handle = "req_" + randomBytes(32).toString("base64url");
    const created = await this.backend.create({
      pk: record.pk, id: this.requestId(handle), type: "entraPendingRequestV2", clientId: owner.clientId,
      connectionId: record.connectionId, ownerKey: record.ownerKey,
      companyGenerations: await this.companyGenerations(record),
      used: false, expiresAt: this.now() + SSO_LINK_TTL_MS, ttl: SSO_LINK_TTL_MS / 1000,
    });
    if (!created) throw new Error("Connection unavailable.");
    return handle;
  }
  private async consumeInvitationBudget(owner: SsoRecord) {
    const id = `request-rate:${Math.floor(this.now() / 60_000)}`;
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await this.backend.read(owner.pk, id);
      const count = current?.requestCount ?? 0;
      if (count >= 4) break;
      const next = { ...owner, _etag: undefined, id, type: "entraRequestRate", requestCount: count + 1,
        expiresAt: this.now() + 120_000, ttl: 120 };
      if (current?._etag ? await this.backend.replace(next, current._etag) : await this.backend.create(next)) return;
    }
    throw new InvitationRateError();
  }
  private requestId(handle: string): string {
    return "request:" + createHash("sha256").update(handle).digest("hex");
  }
  private async pendingRequest(owner: EntraOwner, handle: string): Promise<SsoRecord | null> {
    if (!isPendingRequestHandle(handle)) return null;
    const record = await this.owner(owner);
    if (!record) return null;
    // Never search other partitions or resolve an owner from a public handle.
    const request = await this.backend.read(record.pk, this.requestId(handle));
    if (!request || request.type !== "entraPendingRequestV2" ||
        request.ownerKey !== record.ownerKey || request.connectionId !== record.connectionId ||
        !request.clientId || (owner.clientId && request.clientId !== owner.clientId) || request.used || !request.expiresAt || request.expiresAt <= this.now()) return null;
    return request;
  }
  async pendingRequestExpiry(owner: EntraOwner, handle: string): Promise<number | null> {
    return (await this.pendingRequest(owner, handle))?.expiresAt ?? null;
  }
  async checkPendingRequest(owner: EntraOwner, handle: string, consume = false): Promise<boolean> {
    const request = await this.pendingRequest(owner, handle);
    if (!request) return false;
    if (!consume) return true;
    return this.backend.replace({ ...request, used: true }, request._etag!);
  }
  async copilotClientForRequest(owner: EntraOwner, handle: string) {
    return (await this.pendingRequest(owner, handle))?.clientId;
  }
  async consumePendingCompanyRequest(owner: EntraOwner, handle: string, allowedClients: readonly string[]) {
    const request = await this.pendingRequest(owner, handle);
    if (!request?._etag || !request.clientId || !request.companyGenerations || !allowedClients.includes(request.clientId)) return;
    if (await this.backend.replace({ ...request, used: true }, request._etag)) {
      return { clientId: request.clientId, generations: request.companyGenerations };
    }
  }
  private async companyGenerations(record: SsoRecord, expiresAt = this.now() + SSO_LINK_TTL_MS): Promise<CompanyGenerations> {
    const entries: CompanyGenerations["entries"] = [];
    for (const doc of await this.backend.list(record.pk)) {
      if (doc.type !== "entraCompany" || !belongsToOwner(doc, record)) continue;
      const generation = companyGeneration(doc);
      if (generation) entries.push([doc.id, generation]);
    }
    return { connectionId: record.connectionId, expiresAt, entries };
  }
  async captureCompanyGenerations(owner: EntraOwner): Promise<CompanyGenerations> {
    const record = await this.owner(owner, true);
    if (!record) throw new Error("Company management unavailable.");
    return this.companyGenerations(record);
  }
  async saveManagementSnapshot(owner: EntraOwner, state: string, expiresAt: number) {
    const record = await this.owner(owner, true);
    if (!record || expiresAt <= this.now()) throw new Error("Company management unavailable.");
    const id = managementSnapshotId(state);
    if (await this.backend.read(record.pk, id)) return;
    const companyGenerations = await this.companyGenerations(record, expiresAt);
    if (expiresAt <= this.now()) throw new Error("Company management expired.");
    // Never rebind an already rendered browser state to a different generation.
    await this.backend.create({ pk: record.pk, id, type: "entraManagementSnapshot", ownerKey: record.ownerKey,
      connectionId: record.connectionId, companyGenerations, expiresAt, ttl: Math.ceil((expiresAt - this.now()) / 1000) + 60 });
  }
  async managementSnapshot(owner: EntraOwner, state: string) {
    const record = await this.owner(owner);
    if (!record) return;
    const snapshot = await this.backend.read(record.pk, managementSnapshotId(state));
    if (snapshot?.type === "entraManagementSnapshot" && !snapshot.used && belongsToOwner(snapshot, record) &&
        snapshot.expiresAt !== undefined && snapshot.expiresAt > this.now()) return snapshot.companyGenerations;
  }
  async managementSessionActive(owner: EntraOwner, state: string, revoke = false): Promise<boolean> {
    const record = await this.owner(owner);
    if (!record) return false;
    for (let attempt = 0; attempt < 4; attempt++) {
      const snapshot = await this.backend.read(record.pk, managementSnapshotId(state));
      const now = this.now();
      if (!snapshot?._etag || snapshot.type !== "entraManagementSnapshot" || !belongsToOwner(snapshot, record) ||
          !snapshot.expiresAt || snapshot.expiresAt <= now || snapshot.used) return false;
      // Confirm against the writer, including when a worker observed an older Session read.
      if (await this.backend.replace({ ...snapshot, used: revoke,
        ttl: Math.max(1, Math.ceil((snapshot.expiresAt - now) / 1000)) }, snapshot._etag)) return true;
    }
    return false;
  }
  async consumeOnboardingCode(digest: string, expiresAt: number): Promise<boolean> {
    if (!/^[0-9a-f]{64}$/.test(digest) || expiresAt <= this.now()) return false;
    return this.backend.create({ pk: `redOnboarding:${digest}`, id: "consumed",
      type: "redOnboardingConsumed", ownerKey: "", connectionId: "", expiresAt,
      ttl: Math.ceil((expiresAt - this.now()) / 1000) });
  }
  private isAuthorizedCompany(owner: EntraOwner, company: StoredCompanyCredential): boolean {
    return !!company.authorizationId && company.expiresAt > this.now() &&
      (!owner.clientId || company.copilotClientId === owner.clientId) &&
      currentCompanyApproval(owner, company.companyName, company.companyId, company.approvalProof);
  }
  async listAuthorizedCompanies(owner: EntraOwner, signal?: AbortSignal): Promise<StoredCompanyCredential[]> {
    return (await this.listCompanies(owner, signal)).filter(company => this.isAuthorizedCompany(owner, company));
  }
  async listCurrentAuthorizedCompanies(owner: EntraOwner, allowedActivations?: readonly string[]): Promise<StoredCompanyCredential[]> {
    const signal = AbortSignal.timeout(5_000);
    const allowed = allowedActivations && new Set(allowedActivations);
    if (allowed?.size === 0) return [];
    const candidates = await this.listAuthorizedCompanies(owner, signal);
    const current: StoredCompanyCredential[] = [];
    let failed = false;
    for (const candidate of candidates) {
      if (allowed && (!candidate.authorizationId || !allowed.has(candidate.authorizationId))) continue;
      signal.throwIfAborted();
      try {
        const company = await this.confirmCompanyGeneration(owner, candidate, signal);
        if (company) current.push(company);
      } catch {
        failed = true;
      }
    }
    signal.throwIfAborted();
    const authorized = current.filter(company => this.isAuthorizedCompany(owner, company));
    if (failed && !authorized.length) throw new Error("Company authorization storage unavailable.");
    return authorized;
  }
  private async confirmCompanyGeneration(owner: EntraOwner, candidate: StoredCompanyCredential, signal: AbortSignal) {
    const key = ownerKey(owner), pk = `entra:${key}`, id = companyId(candidate.companyName);
    for (let attempt = 0; attempt < 3; attempt++) {
      signal.throwIfAborted();
      const doc = await this.backend.read(pk, id, signal);
      const company = doc?.credential;
      if (!doc?._etag || doc.pk !== pk || doc.id !== id || doc.type !== "entraCompany" ||
          doc.ownerKey !== key || doc.connectionId !== candidate.connectionId || doc.disconnectedGeneration ||
          !company || company.connectionId !== candidate.connectionId || companyId(company.companyName) !== id ||
          company.authorizationId !== candidate.authorizationId || !this.isAuthorizedCompany(owner, company)) return;

      // Replacing an item resets Cosmos TTL. Anchor retention to its original deadline,
      // separately from credential expiry, so the lifecycle generation also survives.
      const retention = doc.companyRetentionExpiresAt ?? (doc._ts !== undefined && doc.ttl > 0 ? (doc._ts + doc.ttl) * 1000 : undefined);
      const now = this.now();
      if (retention !== undefined && (!Number.isSafeInteger(retention) || retention <= now)) return;
      const checked = retention === undefined ? doc : { ...doc, companyRetentionExpiresAt: retention,
        ttl: Math.ceil((retention - now) / 1000) + 1 };
      // The write authority must accept the observed ETag. A fresher read may retry
      // this same activation, but can never substitute a replacement activation.
      if (await this.backend.replace(checked, doc._etag, signal)) {
        signal.throwIfAborted();
        return (retention === undefined || retention > this.now()) && this.isAuthorizedCompany(owner, company) ? company : undefined;
      }
    }
  }
  async activateCompanies(owner: EntraOwner, companies: CompanyCredentialInput[], expected: CompanyGenerations,
    copilotClientId?: string, auditClientId = copilotClientId, redirectHost?: string, activationIds?: string[]): Promise<string[]> {
    const approved = companies.map(company => {
      const approval = approvedCompany(owner, company.companyName, company.apiKey);
      if (!approval) throw new Error("Verified company onboarding required.");
      return { ...company, companyId: approval.companyId, approvalProof: approval.proof,
        authorizationId: randomUUID(), copilotClientId };
    });
    const saved = await this.persistCompanies(owner, approved, expected);
    for (const company of saved) {
      activationIds?.push(company.authorizationId!);
      auditCompanyAuthorization({ operation: "activate", outcome: "allowed", reason: "company_activated",
        owner, clientId: auditClientId, companyId: company.companyId, companyName: company.companyName, activationId: company.authorizationId, redirectHost });
    }
    return saved.map(company => company.companyName);
  }
  async listCompanies(owner: EntraOwner, signal?: AbortSignal): Promise<StoredCompanyCredential[]> {
    const record = await this.owner(owner, false, signal);
    if (!record) return [];
    const docs = await this.backend.list(record.pk, signal);
    return docs.filter(d => d.type === "entraCompany" && d.ownerKey === record.ownerKey && d.connectionId === record.connectionId && d.credential && d.credential.expiresAt > this.now())
      .map(d => ({ ...d.credential! })).sort((a,b) => a.companyName.localeCompare(b.companyName));
  }
  /** Historical storage format. Only activateCompanies can populate authorization evidence. */
  async saveCompanies(owner: EntraOwner, companies: CompanyCredentialInput[]): Promise<void> {
    const record = await this.owner(owner);
    if (!record) throw new Error("Owner access denied.");
    const saved = await this.persistCompanies(owner, companies.map(({ companyName, apiKey, expiresAt, credentialValidatedAt }) =>
      ({ companyName, apiKey, expiresAt, credentialValidatedAt })), await this.companyGenerations(record));
    if (saved.length !== companies.length) throw new Error("Connection update conflict. Please retry.");
  }

  private async persistCompanies(owner: EntraOwner, companies: (CompanyCredentialInput & Pick<StoredCompanyCredential, "companyId" | "approvalProof" | "authorizationId" | "copilotClientId">)[],
    expected: CompanyGenerations) {
    const record = await this.owner(owner);
    if (!record || record.connectionId !== expected.connectionId) throw new Error("Owner access denied.");
    const generations = new Map(expected.entries);
    // SSO never falls back to the non-encrypted memory encoding.
    const encoded = companies.map(company => {
      const encryptedSecret = encodeStoredApiKey(company.apiKey);
      if (!encryptedSecret.startsWith("enc:")) throw new Error("SSO encrypted storage is not configured.");
      return { company, encryptedSecret };
    });
    const saved: typeof companies = [];
    for (const {company, encryptedSecret} of encoded) {
      const id = companyId(company.companyName);
      for (let attempt = 0; attempt < 5 && expected.expiresAt > this.now(); attempt++) {
        const old = await this.backend.read(record.pk, id);
        if (old && (old.type !== "entraCompany" || !belongsToOwner(old, record) || !old._etag || !companyGeneration(old))) break;
        if ((old ? companyGeneration(old) : undefined) !== generations.get(id)) break;
        const doc: SsoRecord = { pk: record.pk, id, type: "entraCompany", ownerKey: record.ownerKey, connectionId: record.connectionId,
          ttl: Math.max(companyGenerationTtl, Math.ceil((company.expiresAt - this.now()) / 1000)),
          credential: { connectionId: record.connectionId, companyName: company.companyName.trim(), credentialType: "apiKey", encryptedSecret,
            copilotClientId: company.copilotClientId, companyId: company.companyId, approvalProof: company.approvalProof, authorizationId: company.authorizationId,
            expiresAt: company.expiresAt, createdAt: old?.credential?.createdAt ?? this.now(), updatedAt: this.now(), credentialValidatedAt: company.credentialValidatedAt } };
        if (expected.expiresAt <= this.now() || company.expiresAt <= this.now()) break;
        if (old?._etag ? await this.backend.replace(doc, old._etag) : await this.backend.create(doc)) {
          saved.push(company);
          break;
        }
      }
    }
    return saved;
  }
  /** Creates the empty owner partition when a verified browser session is the first connection. */
  async ensureOwner(owner: EntraOwner): Promise<void> {
    if (!await this.owner(owner, true)) throw new Error("Connection unavailable.");
  }
  private async disconnectCandidate(record: SsoRecord, id: string, generation: string | undefined) {
    if (!generation) return;
    const doc = await this.backend.read(record.pk, id);
    if (doc?._etag && doc.type === "entraCompany" && belongsToOwner(doc, record) && doc.credential &&
        companyId(doc.credential.companyName) === id && companyGeneration(doc) === generation) {
      return { doc, etag: doc._etag, credential: doc.credential };
    }
  }
  /**
   * Persistent audit directory. Maps the `red.auth.owner` telemetry pseudonym to the
   * sign-in account (Microsoft or verified email), encrypted at rest. It never stores
   * tokens, codes or API keys, has no TTL and is independent of OAuth grants, MCP sessions
   * and company connections, so it survives disconnects and reconnects.
   */
  async recordAuditIdentity(owner: EntraOwner, signInMethod: "microsoft" | "email" | "onboarding_code", account: string | undefined): Promise<void> {
    const pseudonym = auditOwnerPseudonym(owner);
    if (!pseudonym) return;
    const pk = `redAuditIdentity:${pseudonym}`;
    const encryptedAccount = encryptCredentialSecret(JSON.stringify({ method: signInMethod,
      account: account ?? null, tenantId: owner.tenantId, objectId: owner.objectId }));
    for (let attempt = 0; attempt < 3; attempt++) {
      const existing = await this.backend.read(pk, "identity");
      if (existing && (existing.type !== "redAuditIdentity" || existing.ownerKey !== ownerKey(owner))) return;
      const now = this.now();
      const record: SsoRecord = { pk, id: "identity", type: "redAuditIdentity", ownerKey: ownerKey(owner), connectionId: "", ttl: -1,
        auditIdentity: { encryptedAccount, firstSignInAt: existing?.auditIdentity?.firstSignInAt ?? now, lastSignInAt: now } };
      if (existing ? await this.backend.replace(record, existing._etag!) : await this.backend.create(record)) return;
    }
  }
  /** Administrator lookup. Takes a `red.auth.owner` value from telemetry. */
  async resolveAuditIdentity(pseudonym: string) {
    if (!/^[0-9a-f]{64}$/.test(pseudonym)) return;
    const record = await this.backend.read(`redAuditIdentity:${pseudonym}`, "identity");
    if (record?.type !== "redAuditIdentity" || !record.auditIdentity) return;
    const identity = JSON.parse(decryptCredentialSecret(record.auditIdentity.encryptedAccount)) as
      { method: string; account: string | null; tenantId: string; objectId: string };
    return { ...identity, firstSignInAt: new Date(record.auditIdentity.firstSignInAt).toISOString(),
      lastSignInAt: new Date(record.auditIdentity.lastSignInAt).toISOString() };
  }
  async previewCompanyDisconnect(owner: EntraOwner, name: string, expected: CompanyGenerations) {
    const record = await this.owner(owner);
    if (!record || record.connectionId !== expected.connectionId || expected.expiresAt <= this.now()) return;
    const id = companyId(name);
    return (await this.disconnectCandidate(record, id, new Map(expected.entries).get(id)))?.credential.companyName;
  }
  async removeCompany(owner: EntraOwner, companyName: string, expected: CompanyGenerations): Promise<StoredCompanyCredential | undefined> {
    const record = await this.owner(owner);
    const name = companyName.trim();
    if (!record || record.connectionId !== expected.connectionId || !name || name.length > 200) return;
    const id = companyId(name);
    const generation = new Map(expected.entries).get(id);
    if (!generation) return;
    for (let attempt = 0; attempt < 5 && expected.expiresAt > this.now(); attempt++) {
      const current = await this.disconnectCandidate(record, id, generation);
      if (!current || expected.expiresAt <= this.now()) return;
      const { doc, etag, credential } = current;
      // Remove the secret while retaining a generation so stale "company absent" forms cannot recreate it.
      if (await this.backend.replace({ pk: doc.pk, id, type: doc.type, connectionId: doc.connectionId,
        ownerKey: doc.ownerKey, ttl: -1, disconnectedGeneration: randomUUID() }, etag)) return credential;
    }
  }
}

export function createMemorySsoBackend(): SsoBackend {
  const records = new Map<string, SsoRecord>();
  const key = (pk: string, id: string) => `${pk}|${id}`;
  const sweepExpiry = (record: SsoRecord) =>
    record.oauth || record.type.startsWith("redWrite") || record.type === "entraManagementSnapshot";
  let nextExpiryCleanup = 0;
  return {
    async read(pk,id) { const d = records.get(key(pk,id)); return d ? structuredClone(d) : null; },
    async create(d) {
      const now = Date.now();
      if (sweepExpiry(d) && now >= nextExpiryCleanup) {
        nextExpiryCleanup = now + 60_000;
        for (const [id, record] of records) {
          if (sweepExpiry(record) && record.expiresAt !== undefined && record.expiresAt <= now) records.delete(id);
        }
      }
      const k = key(d.pk,d.id);
      if (records.has(k)) return false;
      records.set(k, structuredClone({...d,_etag:randomUUID()}));
      return true;
    },
    async replace(d, etag) { const k = key(d.pk,d.id); if (!etag || records.get(k)?._etag !== etag) return false; records.set(k, structuredClone({...d,_etag:randomUUID()})); return true; },
    async remove(pk, id, etag) { const k = key(pk,id); if (!etag || records.get(k)?._etag !== etag) return false; records.delete(k); return true; },
    async list(pk) { return [...records.values()].filter(d => d.pk === pk).map(d => structuredClone(d)); },
  };
}
