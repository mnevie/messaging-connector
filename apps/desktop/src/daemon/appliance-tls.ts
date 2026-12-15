import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import path from "node:path";
import {
  createKeyProviderSecretStore,
  type KeyProvider,
} from "../runtime/key-providers.js";
import { TrustedTimeGate } from "../runtime/trusted-time-gate.js";
import { AuditLog } from "./audit-log.js";
import { writeFileAtomicSync0600 } from "./profile-store.js";

export const MNEVIE_DIRECT_SUFFIX = "mnevie.direct";
export const DEFAULT_CERT_RENEWAL_LEAD_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const LOOPBACK_PROXY_HOST = "127.0.0.1";

const INSTALLATION_ED25519_PRIVATE_SECRET_KEY = "appliance_ed25519_private_key_v1";
const INSTALLATION_ED25519_PUBLIC_FILE = "installation-ed25519.pub.json";
const HOST_TLS_PRIVATE_SECRET_KEY = "appliance_tls_private_key_v1";
const HOST_TLS_CERT_META_FILE = "host-tls-cert.json";

export class ApplianceTlsError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = "ApplianceTlsError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

// ============================================================================
// RFC 1918 Private IPv4 Validation, Interface Detection & Rebinding Check
// ============================================================================

/**
 * Validates that `ip` is strictly a private RFC 1918 IPv4 address:
 * - 10/8
 * - 172.16/12
 * - 192.168/16
 * Rejects public IPs, loopback, link-local, CGNAT, IPv6, and malformed values.
 */
export function isPrivateRfc1918Ipv4(ip: string): boolean {
  const parts = ip.trim().split(".");
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    if (part.length > 1 && part.startsWith("0")) return false;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
    octets.push(n);
  }
  const [a, b] = octets as [number, number, number, number];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function detectPrimaryPrivateIpv4(
  interfacesProvider: () => NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces,
): string | null {
  const map = interfacesProvider();
  const candidates: Array<{ name: string; address: string }> = [];
  for (const [name, list] of Object.entries(map)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family === "IPv4" && !info.internal && isPrivateRfc1918Ipv4(info.address)) {
        candidates.push({ name, address: info.address });
      }
    }
  }
  if (candidates.length === 0) {
    return null;
  }
  // Prefer typical primary LAN interfaces (en0, eth0, wlan0) deterministically.
  candidates.sort((x, y) => {
    const score = (n: string): number => {
      if (/^(?:en0|eth0|wlan0)$/i.test(n)) return 0;
      if (/^(?:en|eth|wlan)/i.test(n)) return 1;
      return 2;
    };
    const diff = score(x.name) - score(y.name);
    return diff !== 0 ? diff : x.name.localeCompare(y.name);
  });
  return candidates[0]!.address;
}

export interface DnsRebindingCheckResult {
  hostname: string;
  expectedLocalIp: string;
  resolvedIps: string[];
  matchesLocalIp: boolean;
  rebindingOrFilteringSuspected: boolean;
  reason: string | null;
}

export async function checkDnsRebindingRisk(
  hostname: string,
  expectedLocalIp: string,
  resolve4Impl: (host: string) => Promise<string[]> = (h) => dns.resolve4(h),
): Promise<DnsRebindingCheckResult> {
  if (!isPrivateRfc1918Ipv4(expectedLocalIp)) {
    throw new ApplianceTlsError(
      "non_private_ip_rejected",
      "Expected appliance LAN IP must be a private RFC 1918 IPv4 address.",
      400,
    );
  }
  try {
    const resolvedIps = await resolve4Impl(hostname);
    if (resolvedIps.length === 0) {
      return {
        hostname,
        expectedLocalIp,
        resolvedIps: [],
        matchesLocalIp: false,
        rebindingOrFilteringSuspected: true,
        reason:
          "Router DNS returned no A-records for direct hostname (possible DNS rebinding protection blocking RFC 1918 responses).",
      };
    }
    const allPrivate = resolvedIps.every((ip) => isPrivateRfc1918Ipv4(ip));
    const matches = resolvedIps.includes(expectedLocalIp) && resolvedIps.length === 1;
    return {
      hostname,
      expectedLocalIp,
      resolvedIps,
      matchesLocalIp: matches,
      rebindingOrFilteringSuspected: !matches || !allPrivate,
      reason: !allPrivate
        ? "Resolved hostname points to a non-RFC1918 address."
        : !matches
          ? "Resolved LAN A-record does not match current local private IPv4 address."
          : null,
    };
  } catch (err) {
    return {
      hostname,
      expectedLocalIp,
      resolvedIps: [],
      matchesLocalIp: false,
      rebindingOrFilteringSuspected: true,
      reason: `DNS lookup failed (possible router DNS rebinding filter): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function buildDirectHostname(applianceId: string): string {
  const cleaned = applianceId.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{2,61}[a-z0-9]$/.test(cleaned)) {
    throw new ApplianceTlsError(
      "invalid_appliance_id",
      "Appliance ID must be a valid DNS label (4-63 lowercase alphanumeric/hyphen chars).",
      400,
    );
  }
  return `${cleaned}.${MNEVIE_DIRECT_SUFFIX}`;
}

// ============================================================================
// Local Ed25519 Installation Keypair + Cloud Appliance DNS Client
// ============================================================================

export interface ApplianceKeypairInfo {
  installationId: string;
  publicKeySpkiB64Url: string;
  keyFingerprintSha256: string;
}

export class ApplianceIdentityKeyStore {
  readonly hostTlsDir: string;
  private readonly installationId: string;
  private readonly secretStore: ReturnType<typeof createKeyProviderSecretStore>;

  constructor(options: { baseDir: string; installationId: string; keyProvider: KeyProvider }) {
    this.hostTlsDir = path.join(path.resolve(options.baseDir), "host-tls");
    this.installationId = options.installationId;
    this.secretStore = createKeyProviderSecretStore({
      provider: options.keyProvider,
      installationId: options.installationId,
      profileId: "__host_tls__",
      secretsDir: path.join(this.hostTlsDir, "secrets"),
    });
  }

  async ensureInstallationKeypair(): Promise<ApplianceKeypairInfo> {
    fs.mkdirSync(this.hostTlsDir, { recursive: true, mode: 0o700 });
    const pubPath = path.join(this.hostTlsDir, INSTALLATION_ED25519_PUBLIC_FILE);
    const existingPrivate = await this.secretStore.getSecret(
      INSTALLATION_ED25519_PRIVATE_SECRET_KEY,
    );

    if (existingPrivate && fs.existsSync(pubPath)) {
      const parsed = JSON.parse(fs.readFileSync(pubPath, "utf8")) as ApplianceKeypairInfo;
      return parsed;
    }

    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const privateDerB64 = privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
    const publicDer = publicKey.export({ type: "spki", format: "der" });
    const publicKeySpkiB64Url = publicDer.toString("base64url");
    const keyFingerprintSha256 = crypto.createHash("sha256").update(publicDer).digest("hex");

    await this.secretStore.setSecret(INSTALLATION_ED25519_PRIVATE_SECRET_KEY, privateDerB64);

    const info: ApplianceKeypairInfo = {
      installationId: this.installationId,
      publicKeySpkiB64Url,
      keyFingerprintSha256,
    };
    writeFileAtomicSync0600(pubPath, `${JSON.stringify(info, null, 2)}\n`);
    return info;
  }

  async signBytes(data: Buffer): Promise<string> {
    const privateDerB64 = await this.secretStore.getSecret(
      INSTALLATION_ED25519_PRIVATE_SECRET_KEY,
    );
    if (!privateDerB64) {
      throw new ApplianceTlsError(
        "installation_key_missing",
        "Installation Ed25519 private key is missing.",
        500,
      );
    }
    const keyObj = crypto.createPrivateKey({
      key: Buffer.from(privateDerB64, "base64"),
      format: "der",
      type: "pkcs8",
    });
    return crypto.sign(null, data, keyObj).toString("base64url");
  }

  async ensureLocalTlsPrivateKey(): Promise<{ privateKey: crypto.KeyObject; publicKey: crypto.KeyObject }> {
    fs.mkdirSync(this.hostTlsDir, { recursive: true, mode: 0o700 });
    const existingDerB64 = await this.secretStore.getSecret(HOST_TLS_PRIVATE_SECRET_KEY);
    if (existingDerB64) {
      const privateKey = crypto.createPrivateKey({
        key: Buffer.from(existingDerB64, "base64"),
        format: "der",
        type: "pkcs8",
      });
      const publicKey = crypto.createPublicKey(privateKey);
      return { privateKey, publicKey };
    }
    // Generate local ECDSA P-256 TLS keypair; private key stays wrapped by KeyProvider and NEVER leaves the appliance.
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const derB64 = privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
    await this.secretStore.setSecret(HOST_TLS_PRIVATE_SECRET_KEY, derB64);
    return { privateKey, publicKey };
  }

  async hasLocalTlsPrivateKey(): Promise<boolean> {
    return await this.secretStore.hasSecret(HOST_TLS_PRIVATE_SECRET_KEY);
  }

  async deleteLocalTlsPrivateKey(): Promise<void> {
    await this.secretStore.deleteSecret(HOST_TLS_PRIVATE_SECRET_KEY);
  }
}

export function buildSignedApplianceRequestPayload(params: {
  method: string;
  requestPath: string;
  timestampIso: string;
  nonce: string;
  bodyText: string;
}): Buffer {
  const bodySha256 = crypto.createHash("sha256").update(params.bodyText, "utf8").digest("hex");
  return Buffer.from(
    [params.method.toUpperCase(), params.requestPath, params.timestampIso, params.nonce, bodySha256].join(
      "\n",
    ),
    "utf8",
  );
}

export function verifyApplianceSignature(params: {
  publicKeySpkiB64Url: string;
  payload: Buffer;
  signatureB64Url: string;
}): boolean {
  const pubKey = crypto.createPublicKey({
    key: Buffer.from(params.publicKeySpkiB64Url, "base64url"),
    format: "der",
    type: "spki",
  });
  return crypto.verify(
    null,
    params.payload,
    pubKey,
    Buffer.from(params.signatureB64Url, "base64url"),
  );
}

export interface RegisterApplianceResponse {
  applianceId: string;
  installationId: string;
  directHostname: string;
}

export interface CloudApplianceDnsClientOptions {
  cloudBaseUrl: string;
  installationId: string;
  keyStore: ApplianceIdentityKeyStore;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * Signed HTTP client for the Mnevie Cloud appliance DNS & lifecycle helper:
 * - `POST /api/appliances/register`
 * - `POST /api/appliances/:id/dns/a-record`
 * - `POST /api/appliances/:id/dns/acme-challenge`
 * - `POST /api/appliances/:id/retire`
 * - `POST /api/appliances/:id/removal-notice`
 */
export class CloudApplianceDnsClient {
  private readonly cloudBaseUrl: string;
  private readonly installationId: string;
  private readonly keyStore: ApplianceIdentityKeyStore;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(options: CloudApplianceDnsClientOptions) {
    this.cloudBaseUrl = options.cloudBaseUrl.replace(/\/+$/, "");
    this.installationId = options.installationId;
    this.keyStore = options.keyStore;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
  }

  private async signedPost<TResponse>(
    requestPath: string,
    body: Record<string, unknown>,
    applianceId?: string,
  ): Promise<TResponse> {
    const keyInfo = await this.keyStore.ensureInstallationKeypair();
    const bodyText = JSON.stringify(body);
    const timestampIso = new Date(this.now()).toISOString();
    const nonce = crypto.randomBytes(16).toString("hex");
    const signingPayload = buildSignedApplianceRequestPayload({
      method: "POST",
      requestPath,
      timestampIso,
      nonce,
      bodyText,
    });
    const signature = await this.keyStore.signBytes(signingPayload);

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-mnevie-installation-id": this.installationId,
      "x-mnevie-public-key": keyInfo.publicKeySpkiB64Url,
      "x-mnevie-timestamp": timestampIso,
      "x-mnevie-nonce": nonce,
      "x-mnevie-signature": signature,
    };
    if (applianceId) {
      headers["x-mnevie-appliance-id"] = applianceId;
    }

    const res = await this.fetchImpl(`${this.cloudBaseUrl}${requestPath}`, {
      method: "POST",
      headers,
      body: bodyText,
    });

    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text.trim()) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = { raw: text };
      }
    }

    if (!res.ok) {
      const errMsg =
        typeof parsed["message"] === "string"
          ? parsed["message"]
          : `Cloud appliance API request to ${requestPath} failed with HTTP ${res.status}.`;
      const errCode =
        typeof parsed["code"] === "string" ? parsed["code"] : `cloud_http_${res.status}`;
      throw new ApplianceTlsError(errCode, errMsg, res.status);
    }

    return parsed as TResponse;
  }

  async registerAppliance(params: {
    privateIpv4: string;
    requestedApplianceId?: string;
  }): Promise<RegisterApplianceResponse> {
    if (!isPrivateRfc1918Ipv4(params.privateIpv4)) {
      throw new ApplianceTlsError(
        "non_private_ip_rejected",
        "Refusing to register non-RFC1918 IP address for appliance direct DNS.",
        400,
      );
    }
    const keyInfo = await this.keyStore.ensureInstallationKeypair();
    const resp = await this.signedPost<RegisterApplianceResponse>("/api/appliances/register", {
      installationId: this.installationId,
      publicKeySpkiB64Url: keyInfo.publicKeySpkiB64Url,
      privateIpv4: params.privateIpv4,
      ...(params.requestedApplianceId ? { requestedApplianceId: params.requestedApplianceId } : {}),
    });

    if (resp.installationId !== this.installationId) {
      throw new ApplianceTlsError(
        "cross_installation_mismatch",
        "Cloud registration response installationId does not match local installation.",
        403,
      );
    }
    const expectedHostname = buildDirectHostname(resp.applianceId);
    if (resp.directHostname !== expectedHostname) {
      throw new ApplianceTlsError(
        "direct_hostname_mismatch",
        `Unexpected direct hostname "${resp.directHostname}"; expected "${expectedHostname}".`,
        403,
      );
    }
    return resp;
  }

  async updateARecord(applianceId: string, privateIpv4: string): Promise<{ ok: true; privateIpv4: string }> {
    if (!isPrivateRfc1918Ipv4(privateIpv4)) {
      throw new ApplianceTlsError(
        "non_private_ip_rejected",
        "A-record updates only permit private RFC 1918 IPv4 addresses.",
        400,
      );
    }
    buildDirectHostname(applianceId);
    return await this.signedPost<{ ok: true; privateIpv4: string }>(
      `/api/appliances/${encodeURIComponent(applianceId)}/dns/a-record`,
      {
        installationId: this.installationId,
        applianceId,
        privateIpv4,
      },
      applianceId,
    );
  }

  async setAcmeChallengeTxt(
    applianceId: string,
    action: "present" | "cleanup",
    txtValue: string,
  ): Promise<{ ok: true }> {
    buildDirectHostname(applianceId);
    return await this.signedPost<{ ok: true }>(
      `/api/appliances/${encodeURIComponent(applianceId)}/dns/acme-challenge`,
      {
        installationId: this.installationId,
        applianceId,
        action,
        recordName: `_acme-challenge.${buildDirectHostname(applianceId)}`,
        txtValue,
      },
      applianceId,
    );
  }

  async retireAppliance(applianceId: string): Promise<{ ok: true }> {
    buildDirectHostname(applianceId);
    return await this.signedPost<{ ok: true }>(
      `/api/appliances/${encodeURIComponent(applianceId)}/retire`,
      {
        installationId: this.installationId,
        applianceId,
      },
      applianceId,
    );
  }

  async sendRemovalNotice(
    applianceId: string,
    notice: Record<string, unknown>,
  ): Promise<{ ok: true }> {
    buildDirectHostname(applianceId);
    return await this.signedPost<{ ok: true }>(
      `/api/appliances/${encodeURIComponent(applianceId)}/removal-notice`,
      notice,
      applianceId,
    );
  }
}

// ============================================================================
// DHCP Change Watcher
// ============================================================================

export class DhcpIpWatcher {
  private readonly applianceId: string;
  private readonly dnsClient: Pick<CloudApplianceDnsClient, "updateARecord">;
  private readonly detectIp: () => string | null;
  private readonly intervalMs: number;
  private readonly onUpdated?: (prevIp: string | null, nextIp: string) => void;
  private readonly onError?: (err: Error) => void;

  private lastIp: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: {
    applianceId: string;
    dnsClient: Pick<CloudApplianceDnsClient, "updateARecord">;
    detectIp?: () => string | null;
    intervalMs?: number;
    initialIp?: string | null;
    onUpdated?: (prevIp: string | null, nextIp: string) => void;
    onError?: (err: Error) => void;
  }) {
    this.applianceId = options.applianceId;
    this.dnsClient = options.dnsClient;
    this.detectIp = options.detectIp ?? (() => detectPrimaryPrivateIpv4());
    this.intervalMs = Math.max(1_000, options.intervalMs ?? 30_000);
    this.lastIp = options.initialIp ?? null;
    this.onUpdated = options.onUpdated;
    this.onError = options.onError;
  }

  async checkNow(): Promise<{ changed: boolean; currentIp: string | null }> {
    const currentIp = this.detectIp();
    if (!currentIp || !isPrivateRfc1918Ipv4(currentIp)) {
      return { changed: false, currentIp: null };
    }
    if (currentIp === this.lastIp) {
      return { changed: false, currentIp };
    }
    const prev = this.lastIp;
    try {
      await this.dnsClient.updateARecord(this.applianceId, currentIp);
      this.lastIp = currentIp;
      this.onUpdated?.(prev, currentIp);
      return { changed: true, currentIp };
    } catch (err) {
      this.onError?.(err instanceof Error ? err : new Error(String(err)));
      return { changed: false, currentIp };
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.checkNow();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

// ============================================================================
// RFC 8555 ACME DNS-01 Certificate Manager (`<appliance-id>.mnevie.direct`)
// ============================================================================

export interface AcmeDns01OrderChallenge {
  orderId: string;
  hostname: string;
  token: string;
  txtRecordValue: string;
}

export interface AcmeCertificateBundle {
  hostname: string;
  certificateChainPem: string;
  notBeforeIso: string;
  notAfterIso: string;
  issuer: string;
}

/**
 * Pluggable ACME RFC 8555 directory adapter (supports real Let's Encrypt / Pebble
 * HTTP flows via `createHttpAcmeDirectoryAdapter` or fast deterministic test CAs).
 */
export interface AcmeDirectoryAdapter {
  createDns01Order(params: {
    hostname: string;
    accountThumbprintB64Url: string;
  }): Promise<AcmeDns01OrderChallenge>;
  completeDns01ChallengeAndIssue(params: {
    orderId: string;
    hostname: string;
    publicKeySpkiPem: string;
  }): Promise<AcmeCertificateBundle>;
}

/**
 * Computes RFC 8555 DNS-01 TXT record digest:
 * `BASE64URL(SHA256(token + "." + accountKeyThumbprint))`.
 */
export function computeAcmeDns01TxtValue(token: string, accountThumbprintB64Url: string): string {
  return crypto
    .createHash("sha256")
    .update(`${token}.${accountThumbprintB64Url}`, "utf8")
    .digest("base64url");
}

/**
 * RFC 8555 HTTP ACME Directory adapter for Let's Encrypt / Pebble / compatible ACME servers.
 * Never transmits the appliance's TLS private key; signs ACME JWS envelopes with a local
 * ECDSA P-256 account key and submits only public-key CSR material.
 */
export function createHttpAcmeDirectoryAdapter(options: {
  directoryUrl: string;
  fetchImpl?: typeof fetch;
}): AcmeDirectoryAdapter {
  const fetchImpl = options.fetchImpl ?? fetch;
  const accountKey = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = accountKey.publicKey.export({ format: "jwk" }) as {
    kty: string;
    crv: string;
    x: string;
    y: string;
  };

  let cachedDirectory: { newNonce: string; newAccount: string; newOrder: string } | null = null;
  let accountKid: string | null = null;

  const getDirectory = async () => {
    if (cachedDirectory) return cachedDirectory;
    const res = await fetchImpl(options.directoryUrl);
    if (!res.ok) {
      throw new ApplianceTlsError(
        "acme_directory_unavailable",
        `ACME directory fetch failed (${res.status}).`,
        502,
      );
    }
    cachedDirectory = (await res.json()) as {
      newNonce: string;
      newAccount: string;
      newOrder: string;
    };
    return cachedDirectory;
  };

  const getNonce = async (): Promise<string> => {
    const dir = await getDirectory();
    const res = await fetchImpl(dir.newNonce, { method: "HEAD" });
    const nonce = res.headers.get("replay-nonce");
    if (!nonce) {
      throw new ApplianceTlsError("acme_nonce_missing", "ACME server omitted Replay-Nonce.", 502);
    }
    return nonce;
  };

  const postJws = async (
    url: string,
    payload: unknown,
    useKid: boolean,
  ): Promise<{ status: number; headers: Headers; body: Record<string, unknown>; text: string }> => {
    const nonce = await getNonce();
    const protectedObj: Record<string, unknown> = {
      alg: "ES256",
      nonce,
      url,
      ...(useKid && accountKid ? { kid: accountKid } : { jwk }),
    };
    const protectedB64 = Buffer.from(JSON.stringify(protectedObj), "utf8").toString("base64url");
    const payloadB64 =
      payload === ""
        ? ""
        : Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = crypto
      .sign("sha256", Buffer.from(`${protectedB64}.${payloadB64}`, "utf8"), {
        key: accountKey.privateKey,
        dsaEncoding: "ieee-p1363",
      })
      .toString("base64url");

    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/jose+json" },
      body: JSON.stringify({
        protected: protectedB64,
        payload: payloadB64,
        signature: sig,
      }),
    });
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      body = {};
    }
    return { status: res.status, headers: res.headers, body, text };
  };

  const pendingOrders = new Map<
    string,
    { challengeUrl: string; finalizeUrl: string; orderUrl: string }
  >();

  return {
    async createDns01Order({ hostname, accountThumbprintB64Url }) {
      const dir = await getDirectory();
      if (!accountKid) {
        const acct = await postJws(dir.newAccount, { termsOfServiceAgreed: true }, false);
        accountKid = acct.headers.get("location") ?? null;
      }
      const orderRes = await postJws(
        dir.newOrder,
        { identifiers: [{ type: "dns", value: hostname }] },
        true,
      );
      if (orderRes.status >= 400) {
        throw new ApplianceTlsError("acme_order_failed", "ACME newOrder rejected.", 502);
      }
      const authzUrls = Array.isArray(orderRes.body["authorizations"])
        ? (orderRes.body["authorizations"] as string[])
        : [];
      const finalizeUrl = String(orderRes.body["finalize"] ?? "");
      const orderUrl = orderRes.headers.get("location") ?? finalizeUrl;
      if (!authzUrls[0] || !finalizeUrl) {
        throw new ApplianceTlsError("acme_order_incomplete", "ACME order missing authorizations/finalize.", 502);
      }

      const authzRes = await postJws(authzUrls[0], "", true);
      const challenges = Array.isArray(authzRes.body["challenges"])
        ? (authzRes.body["challenges"] as Array<{ type: string; url: string; token: string }>)
        : [];
      const dnsChallenge = challenges.find((c) => c.type === "dns-01");
      if (!dnsChallenge) {
        throw new ApplianceTlsError("acme_dns01_missing", "ACME server did not offer dns-01 challenge.", 502);
      }

      const orderId = crypto.randomUUID();
      pendingOrders.set(orderId, {
        challengeUrl: dnsChallenge.url,
        finalizeUrl,
        orderUrl,
      });

      return {
        orderId,
        hostname,
        token: dnsChallenge.token,
        txtRecordValue: computeAcmeDns01TxtValue(dnsChallenge.token, accountThumbprintB64Url),
      };
    },

    async completeDns01ChallengeAndIssue({ orderId, hostname, publicKeySpkiPem }) {
      const meta = pendingOrders.get(orderId);
      if (!meta) {
        throw new ApplianceTlsError("acme_order_not_found", `Unknown ACME order "${orderId}".`, 404);
      }
      await postJws(meta.challengeUrl, {}, true);
      const finalizeRes = await postJws(
        meta.finalizeUrl,
        { csr: Buffer.from(publicKeySpkiPem, "utf8").toString("base64url") },
        true,
      );
      const certUrl = String(finalizeRes.body["certificate"] ?? "");
      if (!certUrl) {
        throw new ApplianceTlsError("acme_cert_url_missing", "ACME finalize did not return certificate URL.", 502);
      }
      const certRes = await postJws(certUrl, "", true);
      pendingOrders.delete(orderId);
      const now = Date.now();
      return {
        hostname,
        certificateChainPem: certRes.text,
        notBeforeIso: new Date(now).toISOString(),
        notAfterIso: new Date(now + 90 * 24 * 60 * 60 * 1000).toISOString(),
        issuer: options.directoryUrl,
      };
    },
  };
}

export interface PersistedHostTlsCertificate {
  schemaVersion: 1;
  applianceId: string;
  hostname: string;
  certificateChainPem: string;
  notBeforeIso: string;
  notAfterIso: string;
  issuer: string;
  issuedAtIso: string;
}

export interface LanTlsServeStatus {
  canServe: boolean;
  hostname: string | null;
  expiresAtIso: string | null;
  renewalDue: boolean;
  reason: string | null;
}

export interface AcmeDns01CertificateManagerOptions {
  baseDir: string;
  installationId: string;
  applianceId: string;
  keyStore: ApplianceIdentityKeyStore;
  dnsClient: Pick<CloudApplianceDnsClient, "setAcmeChallengeTxt">;
  acmeAdapter: AcmeDirectoryAdapter;
  trustedTimeGate: TrustedTimeGate;
  auditLog?: AuditLog;
  renewalLeadMs?: number;
  onRenewalWarning?: (warning: { applianceId: string; hostname: string; error: string }) => void;
  now?: () => number;
}

export class AcmeDns01CertificateManager {
  readonly applianceId: string;
  readonly hostname: string;
  readonly certMetaPath: string;

  private readonly keyStore: ApplianceIdentityKeyStore;
  private readonly dnsClient: Pick<CloudApplianceDnsClient, "setAcmeChallengeTxt">;
  private readonly acmeAdapter: AcmeDirectoryAdapter;
  private readonly trustedTimeGate: TrustedTimeGate;
  private readonly auditLog?: AuditLog;
  private readonly renewalLeadMs: number;
  private readonly onRenewalWarning?: (warning: {
    applianceId: string;
    hostname: string;
    error: string;
  }) => void;
  private readonly now: () => number;

  private renewalTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: AcmeDns01CertificateManagerOptions) {
    this.applianceId = options.applianceId;
    this.hostname = buildDirectHostname(options.applianceId);
    this.certMetaPath = path.join(
      path.resolve(options.baseDir),
      "host-tls",
      HOST_TLS_CERT_META_FILE,
    );
    this.keyStore = options.keyStore;
    this.dnsClient = options.dnsClient;
    this.acmeAdapter = options.acmeAdapter;
    this.trustedTimeGate = options.trustedTimeGate;
    this.auditLog = options.auditLog;
    this.renewalLeadMs = Math.max(60_000, options.renewalLeadMs ?? DEFAULT_CERT_RENEWAL_LEAD_MS);
    this.onRenewalWarning = options.onRenewalWarning;
    this.now = options.now ?? (() => Date.now());
  }

  getPersistedCertificate(): PersistedHostTlsCertificate | null {
    if (!fs.existsSync(this.certMetaPath)) {
      return null;
    }
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.certMetaPath, "utf8"),
      ) as PersistedHostTlsCertificate;
      if (parsed.schemaVersion === 1 && typeof parsed.certificateChainPem === "string") {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Orders and persists an exact-name `<appliance-id>.mnevie.direct` TLS certificate
   * via ACME DNS-01. Enforces `TrustedTimeGate`, ensures local private key never
   * leaves the appliance, and ALWAYS cleans up `_acme-challenge` TXT in `finally`.
   */
  async issueOrRenewCertificate(isRenewal = false): Promise<PersistedHostTlsCertificate> {
    await this.trustedTimeGate.assertOperationAllowed("cert_change");

    const { publicKey } = await this.keyStore.ensureLocalTlsPrivateKey();
    const publicKeySpkiPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const accountThumbprintB64Url = crypto
      .createHash("sha256")
      .update(publicKey.export({ type: "spki", format: "der" }))
      .digest("base64url");

    const challenge = await this.acmeAdapter.createDns01Order({
      hostname: this.hostname,
      accountThumbprintB64Url,
    });
    if (challenge.hostname !== this.hostname) {
      throw new ApplianceTlsError(
        "acme_hostname_mismatch",
        `Refusing certificate order for unexpected hostname "${challenge.hostname}".`,
        403,
      );
    }

    let txtPresented = false;
    try {
      await this.dnsClient.setAcmeChallengeTxt(
        this.applianceId,
        "present",
        challenge.txtRecordValue,
      );
      txtPresented = true;

      const bundle = await this.acmeAdapter.completeDns01ChallengeAndIssue({
        orderId: challenge.orderId,
        hostname: this.hostname,
        publicKeySpkiPem,
      });

      if (bundle.hostname !== this.hostname) {
        throw new ApplianceTlsError(
          "certificate_hostname_mismatch",
          `Issued certificate hostname "${bundle.hostname}" does not match exact appliance hostname "${this.hostname}".`,
          403,
        );
      }

      const persisted: PersistedHostTlsCertificate = {
        schemaVersion: 1,
        applianceId: this.applianceId,
        hostname: this.hostname,
        certificateChainPem: bundle.certificateChainPem,
        notBeforeIso: bundle.notBeforeIso,
        notAfterIso: bundle.notAfterIso,
        issuer: bundle.issuer,
        issuedAtIso: new Date(this.now()).toISOString(),
      };
      writeFileAtomicSync0600(this.certMetaPath, `${JSON.stringify(persisted, null, 2)}\n`);

      this.auditLog?.append({
        actorProfileId: "system",
        action: isRenewal ? "appliance.tls_certificate_renewed" : "appliance.tls_certificate_issued",
        outcome: "success",
        metadata: {
          hostname: this.hostname,
          notAfterIso: persisted.notAfterIso,
        },
      });
      return persisted;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.auditLog?.append({
        actorProfileId: "system",
        action: "appliance.tls_certificate_failed",
        outcome: "failed",
        metadata: { isRenewal, hostname: this.hostname },
      });
      this.onRenewalWarning?.({
        applianceId: this.applianceId,
        hostname: this.hostname,
        error: msg,
      });
      throw err;
    } finally {
      if (txtPresented) {
        await this.dnsClient
          .setAcmeChallengeTxt(this.applianceId, "cleanup", challenge.txtRecordValue)
          .catch(() => {});
      }
    }
  }

  /**
   * Fail-closed evaluation of whether LAN HTTPS sessions may be served.
   * Stops serving on untrusted clock, missing private key, hostname mismatch, or expiry.
   */
  async evaluateLanTlsServeStatus(): Promise<LanTlsServeStatus> {
    const timeCheck = await this.trustedTimeGate.canRunOperation("tls");
    if (!timeCheck.allowed) {
      return {
        canServe: false,
        hostname: this.hostname,
        expiresAtIso: null,
        renewalDue: false,
        reason: timeCheck.status.reason ?? "Host clock is untrusted; LAN TLS disabled.",
      };
    }

    const hasKey = await this.keyStore.hasLocalTlsPrivateKey();
    if (!hasKey) {
      return {
        canServe: false,
        hostname: this.hostname,
        expiresAtIso: null,
        renewalDue: true,
        reason: "Local TLS private key is missing; refusing to serve unverified LAN sessions.",
      };
    }

    const cert = this.getPersistedCertificate();
    if (!cert) {
      return {
        canServe: false,
        hostname: this.hostname,
        expiresAtIso: null,
        renewalDue: true,
        reason: "No valid TLS certificate is persisted for this appliance.",
      };
    }
    if (cert.hostname !== this.hostname || cert.applianceId !== this.applianceId) {
      return {
        canServe: false,
        hostname: cert.hostname,
        expiresAtIso: cert.notAfterIso,
        renewalDue: true,
        reason: "Persisted TLS certificate does not match this appliance identity.",
      };
    }

    const nowMs = this.now();
    const notBeforeMs = Date.parse(cert.notBeforeIso);
    const notAfterMs = Date.parse(cert.notAfterIso);
    if (!Number.isFinite(notAfterMs) || nowMs >= notAfterMs) {
      return {
        canServe: false,
        hostname: cert.hostname,
        expiresAtIso: cert.notAfterIso,
        renewalDue: true,
        reason: "TLS certificate has expired; stopping LAN HTTPS sessions until renewed.",
      };
    }
    if (Number.isFinite(notBeforeMs) && nowMs < notBeforeMs) {
      return {
        canServe: false,
        hostname: cert.hostname,
        expiresAtIso: cert.notAfterIso,
        renewalDue: false,
        reason: "TLS certificate is not yet valid.",
      };
    }

    const renewalDue = notAfterMs - nowMs <= this.renewalLeadMs;
    return {
      canServe: true,
      hostname: cert.hostname,
      expiresAtIso: cert.notAfterIso,
      renewalDue,
      reason: null,
    };
  }

  isRenewalDue(): boolean {
    const cert = this.getPersistedCertificate();
    if (!cert) return true;
    const notAfterMs = Date.parse(cert.notAfterIso);
    if (!Number.isFinite(notAfterMs)) return true;
    return notAfterMs - this.now() <= this.renewalLeadMs;
  }

  scheduleRenewalCheck(checkIntervalMs = 6 * 60 * 60 * 1000): void {
    this.stopRenewalSchedule();
    this.renewalTimer = setTimeout(() => {
      void (async () => {
        if (this.isRenewalDue()) {
          try {
            await this.issueOrRenewCertificate(true);
          } catch {
            // Warning callback & audit already recorded.
          }
        }
        this.scheduleRenewalCheck(checkIntervalMs);
      })();
    }, Math.max(1_000, checkIntervalMs));
    this.renewalTimer.unref?.();
  }

  stopRenewalSchedule(): void {
    if (this.renewalTimer) {
      clearTimeout(this.renewalTimer);
      this.renewalTimer = null;
    }
  }
}

// ============================================================================
// `--trusted-origin` Loopback Proxy Policy Validator
// ============================================================================

export interface TrustedOriginValidationResult {
  allowed: boolean;
  secureCookiesRequired: boolean;
  allowShellLaunchCredential: false;
  ignoredForwardedHeaders: string[];
  reason?: string;
}

/**
 * Enforces ADR 008 `--trusted-origin` loopback proxy isolation:
 * - Accepts at most ONE exact HTTPS origin on a dedicated `127.0.0.1` proxy listener
 * - Validates `Host` and `Origin` headers strictly (rejects sibling origins)
 * - Enforces `Secure` cookies (`__Host-` prefix)
 * - Ignores arbitrary `X-Forwarded-*` and `Forwarded` headers
 * - Strictly forbids desktop shell launch credentials on the proxy listener
 */
export class TrustedOriginPolicy {
  readonly trustedOrigin: string;
  readonly expectedHost: string;
  readonly listenerHost = LOOPBACK_PROXY_HOST;
  readonly allowShellLaunchCredential = false as const;
  readonly secureCookiesRequired = true as const;

  constructor(rawOrigin: string) {
    const trimmed = rawOrigin.trim();
    if (!trimmed || /[\s,*]/.test(trimmed)) {
      throw new ApplianceTlsError(
        "invalid_trusted_origin",
        "--trusted-origin must specify exactly one HTTPS origin without wildcards or lists.",
        400,
      );
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new ApplianceTlsError(
        "invalid_trusted_origin",
        `Invalid --trusted-origin URL: "${trimmed}".`,
        400,
      );
    }

    if (parsed.protocol !== "https:") {
      throw new ApplianceTlsError(
        "trusted_origin_https_required",
        "--trusted-origin MUST use https://.",
        400,
      );
    }
    if (parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password) {
      throw new ApplianceTlsError(
        "trusted_origin_exact_origin_only",
        "--trusted-origin must be a bare HTTPS origin without path, query, fragment, or credentials.",
        400,
      );
    }

    this.trustedOrigin = parsed.origin;
    this.expectedHost = parsed.host.toLowerCase();
  }

  validateRequest(request: {
    listenerAddress: string;
    headers: Readonly<Record<string, string | string[] | undefined>>;
    method: string;
    hasShellLaunchCredential?: boolean;
  }): TrustedOriginValidationResult {
    const ignoredForwardedHeaders: string[] = [];
    for (const key of Object.keys(request.headers)) {
      const lower = key.toLowerCase();
      if (lower.startsWith("x-forwarded-") || lower === "forwarded") {
        ignoredForwardedHeaders.push(lower);
      }
    }

    if (request.listenerAddress !== this.listenerHost) {
      return {
        allowed: false,
        secureCookiesRequired: true,
        allowShellLaunchCredential: false,
        ignoredForwardedHeaders,
        reason: `Trusted-origin proxy must bind exclusively to ${this.listenerHost}.`,
      };
    }

    if (request.hasShellLaunchCredential) {
      return {
        allowed: false,
        secureCookiesRequired: true,
        allowShellLaunchCredential: false,
        ignoredForwardedHeaders,
        reason: "Desktop shell launch credentials are strictly forbidden on the --trusted-origin proxy listener.",
      };
    }

    const rawHost = request.headers["host"] ?? request.headers["Host"];
    const hostVal = (Array.isArray(rawHost) ? rawHost[0] : rawHost)?.trim().toLowerCase();
    if (!hostVal || hostVal !== this.expectedHost) {
      return {
        allowed: false,
        secureCookiesRequired: true,
        allowShellLaunchCredential: false,
        ignoredForwardedHeaders,
        reason: `Host header "${hostVal ?? ""}" does not match trusted origin host "${this.expectedHost}".`,
      };
    }

    const rawOrigin = request.headers["origin"] ?? request.headers["Origin"];
    const originVal = (Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin)?.trim();
    const isMutating = !["GET", "HEAD", "OPTIONS"].includes(request.method.toUpperCase());

    if (originVal) {
      let parsedOrigin: string;
      try {
        parsedOrigin = new URL(originVal).origin;
      } catch {
        return {
          allowed: false,
          secureCookiesRequired: true,
          allowShellLaunchCredential: false,
          ignoredForwardedHeaders,
          reason: "Malformed Origin header.",
        };
      }
      if (parsedOrigin !== this.trustedOrigin) {
        return {
          allowed: false,
          secureCookiesRequired: true,
          allowShellLaunchCredential: false,
          ignoredForwardedHeaders,
          reason: `Origin "${parsedOrigin}" does not match configured --trusted-origin "${this.trustedOrigin}".`,
        };
      }
    } else if (isMutating) {
      return {
        allowed: false,
        secureCookiesRequired: true,
        allowShellLaunchCredential: false,
        ignoredForwardedHeaders,
        reason: "Origin header is required for mutating requests on --trusted-origin proxy.",
      };
    }

    return {
      allowed: true,
      secureCookiesRequired: true,
      allowShellLaunchCredential: false,
      ignoredForwardedHeaders,
    };
  }
}
