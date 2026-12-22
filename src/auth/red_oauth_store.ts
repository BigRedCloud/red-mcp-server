import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { ownerKey, type EntraOwner, SsoBackend, SsoRecord } from "./entra_store.js";
import { auditCompanyAuthorization } from "../telemetry/company_authorization.js";

export const oauthHandle = () => randomBytes(32).toString("base64url");
export const isOAuthHandle = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const grantFamilyBinding = (family: string) => digest(`red-oauth-grant-family:${family}`);

export type HeldCompany = { companyName: string; encryptedSecret: string };
export type HeldCompanies = {
  sessionState: string;
  owner: EntraOwner;
  expiresAt: number;
  companies: HeldCompany[];
};
export type OAuthPhase = "awaiting_approval" | "approving" | "awaiting_continue" | "completed" | "cancelled";
export type ApprovalResults = { connected: string[]; failed: string[] };
export type OAuthAuthorization = {
  clientId: string;
  redirectUri: string;
  resource: string;
  issuer: string;
  scope: string;
  challenge: string;
  state?: string;
  owner?: EntraOwner;
  consentOwner?: EntraOwner;
  codeExpiresAt?: number;
  companyAuthorizations?: string[];
  auditTransactionId?: string;
  heldCompanies?: HeldCompanies;
  phase?: OAuthPhase;
  revision?: string;
  consentSession?: string;
  results?: ApprovalResults;
};
export type OAuthGrant = Pick<OAuthAuthorization, "clientId" | "resource" | "issuer" | "scope"> & {
  owner: EntraOwner;
  refreshExpiresAt: number;
  companyAuthorizations?: string[];
};
type OAuthAccessGrant = OAuthGrant & { grantFamilyBinding?: string; connectionVerified?: boolean; verificationFamilyId?: string };
type ConnectionVerification = { expiresAt: number; attempts: number; verified?: true };
type OAuthRefreshGrant = OAuthGrant & { secretHash: string; rotatedHashes: string[]; grantFamilyBinding?: string; verification?: ConnectionVerification };
const verificationLifetime = 5 * 60_000;
const verificationAttemptLimit = 5;
type OAuthRecords = {
  client: { issuer: string; redirectUris: string[] };
  authorization: OAuthAuthorization;
  access: OAuthAccessGrant & { familyId?: string };
  refresh: OAuthRefreshGrant;
};
export type OAuthRecord = OAuthRecords[keyof OAuthRecords];
type Stored<T> = SsoRecord & { oauth: T };
export const sameOAuthOwner = (a: EntraOwner, b: EntraOwner) =>
  ownerKey(a) === ownerKey(b);

export class RedOAuthStore {
  constructor(private backend: SsoBackend, private now = Date.now) {}

  private location(kind: keyof OAuthRecords, handle: string) {
    return this.recordLocation(kind, digest(handle));
  }
  private recordLocation(kind: keyof OAuthRecords, id: string) {
    return { id, pk: `redOAuth:${kind}:${id}`, type: `redOAuth:${kind}` };
  }
  private read<K extends keyof OAuthRecords>(kind: K, handle: string, includeInactive = false, signal?: AbortSignal) {
    return this.readRecord(kind, isOAuthHandle(handle) ? digest(handle) : "", includeInactive, signal);
  }
  private async readRecord<K extends keyof OAuthRecords>(kind: K, id: string, includeInactive = false,
    signal?: AbortSignal): Promise<Stored<OAuthRecords[K]> | null> {
    if (!isOAuthHandle(id)) return null;
    const { pk, type } = this.recordLocation(kind, id);
    const record = await this.backend.read(pk, id, signal);
    if (record?.pk !== pk || record.id !== id || record.type !== type || !record.oauth || (!includeInactive && (record.used ||
        (record.expiresAt !== undefined && record.expiresAt <= this.now())))) return null;
    return record as Stored<OAuthRecords[K]>;
  }

  private create<K extends keyof OAuthRecords>(kind: K, handle: string, data: OAuthRecords[K], expiresAt?: number) {
    return this.backend.create({
      ...this.location(kind, handle), ownerKey: "", connectionId: "", oauth: data,
      expiresAt, ttl: expiresAt === undefined ? -1 : Math.max(1, Math.ceil((expiresAt - this.now()) / 1000)),
    });
  }

  async register(issuer: string, redirectUris: string[]) {
    // These are public clients with no client-specific privileges. Reuse identical
    // registrations so retries cannot fill storage with duplicate callback sets.
    const clientId = digest(JSON.stringify([issuer, redirectUris]));
    if (!await this.create("client", clientId, { issuer, redirectUris }) && !await this.client(clientId, issuer)) {
      throw new Error("OAuth registration unavailable.");
    }
    return clientId;
  }

  async client(clientId: string, issuer: string) {
    const record = (await this.read("client", clientId))?.oauth;
    if (record?.issuer === issuer) return record;
  }

  async begin(data: OAuthAuthorization) {
    const handle = oauthHandle();
    if (!await this.create("authorization", handle, { ...data, phase: "awaiting_approval", revision: oauthHandle(), auditTransactionId: randomUUID() }, this.now() + 600_000)) {
      throw new Error("OAuth unavailable.");
    }
    return handle;
  }

  async pending(handle: string) {
    const record = await this.read("authorization", handle);
    const data = record?.oauth;
    return data?.phase && data.phase !== "completed" && data.phase !== "cancelled" ? data : undefined;
  }

  private async replaceAuthorization(record: Stored<OAuthAuthorization>, oauth: OAuthAuthorization, used = record.used) {
    if (!record._etag || !record.expiresAt) return false;
    const remaining = record.expiresAt - this.now();
    // Expired records may only be scrubbed/cancelled, never made usable again.
    if (remaining <= 0 && oauth.phase !== "cancelled") return false;
    return this.backend.replace({ ...record, oauth, used, ttl: Math.max(1, Math.ceil(remaining / 1000)) }, record._etag);
  }

  private binding(data: OAuthAuthorization, owner: EntraOwner, session: string) {
    return !!data.consentOwner && sameOAuthOwner(data.consentOwner, owner) && data.consentSession === session;
  }

  async bindConsentOwner(handle: string, owner: EntraOwner, session: string): Promise<boolean> {
    const record = await this.read("authorization", handle);
    if (!record?._etag || !record.oauth.phase || record.oauth.phase === "completed" || record.oauth.phase === "cancelled") return false;
    if (record.oauth.consentOwner) {
      if (this.binding(record.oauth, owner, session)) return true;
      await this.invalidate(handle);
      return false;
    }
    if (record.oauth.phase !== "awaiting_approval") return false;
    return this.replaceAuthorization(record, { ...record.oauth, consentOwner: owner, consentSession: session });
  }

  private withoutHeld(oauth: OAuthAuthorization): OAuthAuthorization {
    const { heldCompanies: _held, ...rest } = oauth;
    return rest;
  }

  async invalidate(handle: string): Promise<boolean> {
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        const record = await this.read("authorization", handle, true);
        if (!record || record.oauth.phase === "completed" || record.oauth.phase === "cancelled") return true;
        if (await this.replaceAuthorization(record, { ...this.withoutHeld(record.oauth),
          phase: "cancelled", revision: oauthHandle() }, true)) return true;
      }
    } catch { /* Report only the fixed diagnostic below. */ }
    console.warn("RED OAuth transaction cleanup failed.");
    return false;
  }

  async holdCompanies(handle: string, owner: EntraOwner, sessionState: string, companies: HeldCompany[]): Promise<"held" | "mismatch" | "too_many" | "unavailable"> {
    const record = await this.read("authorization", handle);
    if (!record?._etag || record.oauth.phase !== "awaiting_approval" || !record.expiresAt) return "unavailable";
    if (!this.binding(record.oauth, owner, sessionState)) {
      await this.invalidate(handle);
      return "mismatch";
    }
    const previous = record.oauth.heldCompanies;
    if (previous && (!sameOAuthOwner(previous.owner, owner) || previous.sessionState !== sessionState || previous.expiresAt <= this.now())) {
      await this.invalidate(handle);
      return "mismatch";
    }
    const merged = new Map((previous?.companies ?? []).map(company => [company.companyName.trim().toLowerCase(), company]));
    for (const company of companies) merged.set(company.companyName.trim().toLowerCase(), company);
    if (merged.size > 5) return "too_many";
    const heldCompanies: HeldCompanies = { sessionState, owner, expiresAt: record.expiresAt, companies: [...merged.values()] };
    return await this.replaceAuthorization(record, { ...record.oauth, heldCompanies, revision: oauthHandle() }) ? "held" : "unavailable";
  }

  async startApproval(handle: string, owner: EntraOwner, session: string, revision: string) {
    const record = await this.read("authorization", handle);
    if (!record?._etag || record.oauth.phase !== "awaiting_approval" || record.oauth.revision !== revision ||
        !this.binding(record.oauth, owner, session) || !record.expiresAt) return;
    const held = record.oauth.heldCompanies;
    if (held && (!sameOAuthOwner(held.owner, owner) || held.sessionState !== session || held.expiresAt <= this.now())) {
      await this.invalidate(handle);
      return;
    }
    const next = { ...this.withoutHeld(record.oauth), phase: "approving" as const, revision: oauthHandle() };
    if (!await this.replaceAuthorization(record, next)) return;
    return { revision: next.revision, expiresAt: record.expiresAt, companies: held?.companies ?? [] };
  }

  async isApproving(handle: string, owner: EntraOwner, session: string, revision: string) {
    const record = await this.read("authorization", handle);
    return !!record && record.oauth.phase === "approving" && record.oauth.revision === revision &&
      this.binding(record.oauth, owner, session);
  }

  async resolveApproval(handle: string, owner: EntraOwner, session: string, revision: string,
    companyAuthorizations: string[], results?: ApprovalResults) {
    const record = await this.read("authorization", handle);
    if (!record || record.oauth.phase !== "approving" || record.oauth.revision !== revision ||
        !this.binding(record.oauth, owner, session)) return false;
    return this.replaceAuthorization(record, { ...record.oauth, companyAuthorizations, results,
      phase: results ? "awaiting_continue" : "completed", revision: oauthHandle(),
      ...(results ? {} : { owner, codeExpiresAt: Math.min(this.now() + 120_000, record.expiresAt!) }) });
  }

  async finish(handle: string, owner: EntraOwner, session: string, revision: string, companyAuthorizations: string[]) {
    const record = await this.read("authorization", handle);
    if (!record || record.oauth.phase !== "awaiting_continue" || record.oauth.revision !== revision ||
        !this.binding(record.oauth, owner, session) ||
        companyAuthorizations.some(id => !record.oauth.companyAuthorizations?.includes(id))) return false;
    return this.replaceAuthorization(record, { ...record.oauth, owner, companyAuthorizations,
      phase: "completed", revision: oauthHandle(), codeExpiresAt: Math.min(this.now() + 120_000, record.expiresAt!) });
  }

  async cancel(handle: string, owner: EntraOwner, session: string, revision: string) {
    const record = await this.read("authorization", handle);
    if (!record || record.oauth.phase !== "awaiting_approval" || record.oauth.revision !== revision ||
        !this.binding(record.oauth, owner, session)) return false;
    return this.replaceAuthorization(record, { ...this.withoutHeld(record.oauth), phase: "cancelled", revision: oauthHandle() }, true);
  }

  async exchangeCode(handle: string, clientId: string, redirectUri: string, issuer: string, resource: string, verifier: string, requireVerification = false) {
    // Include inactive records to correlate rejections. They still fail closed below.
    const record = await this.read("authorization", handle, true).catch(error => {
      auditCompanyAuthorization({ operation: "code_exchange", outcome: "failed", reason: "code_issuance_failed" });
      throw error;
    });
    const data = record?.oauth;
    const bound = data && data.clientId === clientId && data.redirectUri === redirectUri && data.issuer === issuer && data.resource === resource;
    const auditTransactionId = bound ? data.auditTransactionId : undefined;
    const redirectHost = bound ? new URL(data.redirectUri).hostname : undefined;
    auditCompanyAuthorization({ operation: "code_exchange", outcome: "attempted", reason: "code_exchange_attempted", auditTransactionId, redirectHost });
    const denied = (reason: "code_binding_mismatch" | "code_unavailable" | "code_expired" | "code_pkce_mismatch" | "code_replayed") => {
      auditCompanyAuthorization({ operation: "code_exchange", outcome: "denied", reason, auditTransactionId, redirectHost });
    };
    if (!record?._etag || data?.phase !== "completed" || !data.owner || !data.codeExpiresAt) return denied("code_unavailable");
    if (!bound) return denied("code_binding_mismatch");
    if (record.used) return denied("code_replayed");
    const now = this.now();
    if (data.codeExpiresAt <= now || (record.expiresAt !== undefined && record.expiresAt <= now)) return denied("code_expired");
    if (data.challenge !== digest(verifier)) return denied("code_pkce_mismatch");
    try {
      if (!await this.replaceAuthorization(record, data, true)) return denied("code_unavailable");
      const grant = { clientId, issuer, resource, owner: data.owner, scope: data.scope, companyAuthorizations: data.companyAuthorizations,
        refreshExpiresAt: this.now() + 86_400_000 };
      const family = oauthHandle(), secret = oauthHandle();
      if (!await this.create("refresh", family, { ...grant, grantFamilyBinding: grantFamilyBinding(family),
        secretHash: digest(secret), rotatedHashes: [], ...(requireVerification ? {
          verification: { expiresAt: this.now() + verificationLifetime, attempts: 0 },
        } : {}) }, grant.refreshExpiresAt)) {
        throw new Error("OAuth token issuance unavailable.");
      }
      const result = await this.issueAccess(grant, family, secret);
      auditCompanyAuthorization({ operation: "code_exchange", outcome: "allowed", reason: "code_grant_issued",
        auditTransactionId, owner: data.owner, clientId, grantFamilyBinding: grantFamilyBinding(family),
        authorizedActivationCount: data.companyAuthorizations?.length ?? 0, redirectHost });
      return result;
    } catch (error) {
      auditCompanyAuthorization({ operation: "code_exchange", outcome: "failed", reason: "code_issuance_failed", auditTransactionId });
      throw error;
    }
  }

  async exchangeRefresh(token: string, clientId: string, issuer: string, resource: string, scope?: string) {
    const denied = (reason: "refresh_rejected" | "refresh_replay_or_rotation_limit" = "refresh_rejected") => {
      auditCompanyAuthorization({ operation: "refresh", outcome: "denied", reason });
    };
    const [family, secret, extra] = token.split(".");
    if (!isOAuthHandle(family) || !isOAuthHandle(secret) || extra !== undefined) return denied();
    const presentedHash = digest(secret);
    const binding = grantFamilyBinding(family);
    const signal = AbortSignal.timeout(5_000);
    for (let attempt = 0; attempt < 4; attempt++) {
      signal.throwIfAborted();
      const record = await this.read("refresh", family, false, signal);
      const data = record?.oauth;
      if (!record?._etag || !data || !this.familyActive(record) || data.clientId !== clientId ||
          data.issuer !== issuer || data.resource !== resource || (data.grantFamilyBinding && data.grantFamilyBinding !== binding)) return denied();
      // A known retired token means another party might hold the active token.
      if (data.rotatedHashes.includes(presentedHash) ||
          (data.secretHash === presentedHash && data.rotatedHashes.length >= 128)) {
        if (await this.replaceFamily({ ...record, used: true }, record._etag, signal)) return denied("refresh_replay_or_rotation_limit");
        continue;
      }
      if (data.secretHash !== presentedHash ||
          (scope && !scope.split(" ").every(item => data.scope.split(" ").includes(item)))) return denied();
      const nextSecret = oauthHandle();
      const next = { ...data, grantFamilyBinding: binding, scope: scope ?? data.scope, secretHash: digest(nextSecret),
        rotatedHashes: [...data.rotatedHashes, presentedHash] };
      if (await this.replaceFamily({ ...record, oauth: next }, record._etag, signal)) {
        signal.throwIfAborted();
        const { owner, refreshExpiresAt } = next;
        const result = await this.issueAccess({ owner, refreshExpiresAt, clientId, issuer, resource, scope: next.scope,
          companyAuthorizations: next.companyAuthorizations }, family, nextSecret);
        auditCompanyAuthorization({ operation: "refresh", outcome: "allowed", reason: "refresh_rotated", owner, clientId,
          grantFamilyBinding: grantFamilyBinding(family), authorizedActivationCount: next.companyAuthorizations?.length ?? 0 });
        return result;
      }
    }
    // Repeated conflicts can hide the winning rotation from this Session reader.
    // An ambiguous outcome must not be reported as a completed replay block.
    throw new Error("OAuth refresh storage unavailable.");
  }

  private familyActive(record: Stored<OAuthRefreshGrant>): boolean {
    return !record.used && Number.isSafeInteger(record.expiresAt) &&
      record.expiresAt === record.oauth.refreshExpiresAt && record.oauth.refreshExpiresAt > this.now();
  }

  private async replaceFamily(record: Stored<OAuthRefreshGrant>, etag: string, signal: AbortSignal) {
    signal.throwIfAborted();
    // Every replace updates Cosmos _ts. Keep expiry anchored to grant issuance.
    const remaining = record.oauth.refreshExpiresAt - this.now();
    if (remaining <= 0) return false;
    return this.backend.replace({ ...record, ttl: Math.ceil(remaining / 1000) }, etag, signal);
  }

  private async issueAccess(grant: OAuthGrant, family: string, secret: string) {
    const access = oauthHandle();
    const now = this.now();
    const expiresIn = Math.max(0, Math.min(900, Math.floor((grant.refreshExpiresAt - now) / 1000)));
    if (!expiresIn || !await this.create("access", access, { ...grant, familyId: digest(family),
      grantFamilyBinding: grantFamilyBinding(family) }, now + expiresIn * 1000)) throw new Error("OAuth token issuance unavailable.");
    return { access_token: `red_at_${access}`, refresh_token: `red_rt_${family}.${secret}`, token_type: "Bearer", expires_in: expiresIn, scope: grant.scope };
  }

  async access(token: string, issuer: string, resource: string): Promise<OAuthAccessGrant | undefined> {
    if (!token.startsWith("red_at_")) return;
    const signal = AbortSignal.timeout(5_000);
    const access = await this.read("access", token.slice(7), false, signal);
    if (!access || typeof access.expiresAt !== "number" || !Number.isSafeInteger(access.expiresAt) || access.oauth.issuer !== issuer ||
        access.oauth.resource !== resource || !access.oauth.grantFamilyBinding) return;
    const { familyId, ...grant } = access.oauth;
    if (!isOAuthHandle(familyId)) return;
    const deadline = Math.min(access.expiresAt, grant.refreshExpiresAt);
    for (let attempt = 0; attempt < 3 && deadline > this.now(); attempt++) {
      signal.throwIfAborted();
      const family = await this.readRecord("refresh", familyId, false, signal);
      if (!family?._etag || !this.familyActive(family) || family.oauth.grantFamilyBinding !== grant.grantFamilyBinding ||
          family.oauth.issuer !== issuer || family.oauth.resource !== resource || family.oauth.clientId !== grant.clientId ||
          family.oauth.refreshExpiresAt !== grant.refreshExpiresAt || !sameOAuthOwner(family.oauth.owner, grant.owner)) return;
      if (deadline <= this.now()) return;
      // Check the canonical refresh record against the writer, even after a stale Session read.
      if (await this.replaceFamily(family, family._etag, signal)) {
        signal.throwIfAborted();
        if (deadline <= this.now()) return;
        // Only the canonical family determines verification, including after refresh.
        return { ...grant, ...(family.oauth.verification ? {
          connectionVerified: family.oauth.verification.verified === true, verificationFamilyId: familyId,
        } : {}) };
      }
    }
  }

  private connectionProof(record: Stored<OAuthRefreshGrant>, key: string) {
    // Domain-separate the proof key from the existing credential encryption material.
    const proofKey = createHmac("sha256", key).update("red-connection-verification-key-v1").digest();
    return createHmac("sha256", proofKey).update(JSON.stringify(["red-connection-verification-v1", record.id,
      ownerKey(record.oauth.owner), record.oauth.issuer, record.oauth.resource, record.oauth.clientId,
      record.oauth.verification?.expiresAt])).digest("base64url");
  }

  async connectionChallenge(token: string, issuer: string, resource: string, key: string) {
    if (!key) return;
    const grant = await this.access(token, issuer, resource);
    if (!grant || grant.connectionVerified !== false || !grant.verificationFamilyId) return;
    const record = await this.readRecord("refresh", grant.verificationFamilyId);
    const verification = record?.oauth.verification;
    if (!record || !this.familyActive(record) || !verification || verification.verified ||
        verification.expiresAt <= this.now() || verification.attempts >= verificationAttemptLimit ||
        record.oauth.grantFamilyBinding !== grant.grantFamilyBinding || !sameOAuthOwner(record.oauth.owner, grant.owner)) return;
    return { challenge: record.id + "." + this.connectionProof(record, key), expiresAt: verification.expiresAt };
  }

  async redeemConnectionChallenge(value: unknown, owner: EntraOwner, issuer: string, resource: string, key: string) {
    if (!key || typeof value !== "string" || value.length !== 87) return false;
    const [id, proof] = value.split(".");
    if (!isOAuthHandle(id) || !isOAuthHandle(proof)) return false;
    const signal = AbortSignal.timeout(5_000);
    for (let attempt = 0; attempt < 4; attempt++) {
      const record = await this.readRecord("refresh", id, false, signal);
      const verification = record?.oauth.verification;
      if (!record?._etag || !this.familyActive(record) || !verification || verification.verified ||
          verification.expiresAt <= this.now() || verification.attempts >= verificationAttemptLimit ||
          record.oauth.issuer !== issuer || record.oauth.resource !== resource || !sameOAuthOwner(record.oauth.owner, owner)) return false;
      const matches = timingSafeEqual(Buffer.from(proof), Buffer.from(this.connectionProof(record, key)));
      const next = { ...verification, attempts: verification.attempts + 1, ...(matches ? { verified: true as const } : {}) };
      if (verification.expiresAt <= this.now()) return false;
      if (await this.replaceFamily({ ...record, oauth: { ...record.oauth, verification: next } }, record._etag, signal)) return matches;
    }
    return false;
  }
}
