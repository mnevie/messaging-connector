# ADR 008 Phase 0 Feasibility Verification & Numerical A12 Budgets (`MNE-855`, `MNE-856`, `MNE-859`)

**Status:** Accepted — Binding Gate for ADR 008 Phases 1–4  
**Date:** 2026-12-15  
**Scope:** Headless Multi-User Personal Brain Daemon (`@mnevie/messaging-connector`, `@mnevie/connector-core`, `@mnevie/incoming-whatsapp`, `@mnevie/brain-*` 0.1.7)

---

## 1. Executive Summary

This document records the Phase 0 technical feasibility findings, platform security invariants, signed macOS embedded daemon architecture, and binding **A12 multi-profile performance & resource budgets** required before rolling out headless and family multi-profile deployments under ADR 008.

All Phase 0 runtime invariants are backed by automated verification in `apps/desktop/src/runtime/phase0-feasibility.test.ts` and `apps/desktop/src/runtime/phase1-runtime.test.ts`.

---

## 2. Production Key Providers per Platform (`MNE-855`)

Every production Brain installation MUST wrap profile-scoped secrets (`vault_dek_v1`, `vault_inbox_keys_v1`, `vault_cloud_backup_password_v1`, `ai_permissions_enc_key_v1`) using a platform-native `KeyProvider` (`apps/desktop/src/runtime/key-providers.ts`) with HKDF-SHA256 subkey derivation and AES-256-GCM authenticated wrapping bound to `(installationId, profileId, purpose, version)`.

| Platform / Deployment | Production Key Provider | Storage & Access Mechanism | Cold-Boot Behavior |
|---|---|---|---|
| **macOS** (`launchd` / Desktop) | `MacOsKeychainKeyProvider` | `/usr/bin/security` service-scoped Keychain item (`com.mnevie.brain.master-key`) | Unlocks via login/system keychain; fails closed if keychain is locked or item missing |
| **Windows** (Service / Interactive) | `WindowsDpapiKeyProvider` | Electron `safeStorage` (DPAPI) when inside Electron; PowerShell `ProtectedData::Protect/Unprotect` (`CurrentUser` or `LocalMachine`) in pure Node.js | Unwraps DPAPI master blob; refuses `basic_text` or missing blob |
| **Linux (`systemd`)** | `LinuxSystemdCredentialKeyProvider` | `$CREDENTIALS_DIRECTORY/mnevie-master-key` provisioned via `LoadCredentialEncrypted=` (`systemd-creds encrypt`) | Verifies regular file, mode `0400`/`0600`, owner `root` or service UID; fails closed otherwise |
| **Docker / Container** | `DockerExternalKeyfileProvider` | External keyfile at `$MNEVIE_KEYFILE_PATH`, mounted strictly **outside** `dataDir` | Enforces mode `0600`/`0400`, rejects symlinks, rejects paths inside `dataDir`, rejects `0644` |

### Hard Production Security Invariants

1. **Explicit Exclusion of Insecure Fallbacks:** `createNodeTestFileSecretStore`, plaintext JSON keystores, and ephemeral in-memory stores (`createInMemorySecretStore`) are **explicitly prohibited** when `NODE_ENV === "production"` or when `allowTestFallback !== true` (`createProductionKeyProvider`, `assertNoProductionTestFallback`, and `brain-worker.ts` `resolveSecretStore()`).
2. **Zero Silent Key Regeneration Over Existing Vault Data:** Both `DockerExternalKeyfileProvider` and `brain-worker.ts` (`loadOrProvisionVaultSecrets`) distinguish an intentionally new empty vault from a missing/unreadable key over existing encrypted data (`vault.sqlite` or `*.wrapped.json`). If encrypted data exists and the key is absent or has insecure permissions (e.g. `0644`), startup **fails closed** and never generates a replacement DEK.
3. **Atomic Key Rotation Journal:** `rotateWrappingKey()` writes an `in_progress` journal, re-wraps all profile secrets under `newKeyVersion`, verifies unwrap + optional vault reopen (`verifyReopen`), and only then persists the new master key and atomically replaces `*.wrapped.json` (`0600`). Any verification failure rolls back without retiring the prior wrapping key.

---

## 3. Linux Native Dependency Verification (`MNE-855`)

Building on [`docs/SQLITE_VECTOR_BACKEND_DECISION.md`](./SQLITE_VECTOR_BACKEND_DECISION.md):

1. **Encrypted SQLite (`better-sqlite3-multiple-ciphers@13.2.0`):**
   - Uses `cipher = 'chacha20'`, `WAL`, `synchronous = FULL`, and built-in `FTS5`.
   - Verified native prebuild / compilation path on both **`linux/amd64`** (`x86_64`) and **`linux/arm64`** (`aarch64`, e.g., Raspberry Pi 5 / ARM NAS) under Node.js `>=22.12.0` without Electron runtime dependencies.
2. **Vector Search (Wasm SIMD128 + Pure-JS Fallback):**
   - Zero native `.so` vector extension dependency (`sqlite-vec` remains rejected for primary search).
   - Active `768d` Int8-quantized embeddings hydrate into `WebAssembly.Memory` and execute 4x-unrolled Wasm SIMD128 (`i32x4.dot_i16x8_s`) scans on both `linux/amd64` (SSE4.1+/AVX2) and `linux/arm64` (NEON), with automatic scalar JS fallback if SIMD128 is unavailable.
3. **Local OCR on Linux (`MNE-861`):**
   - Neither Apple Vision nor Windows OCR exists on Linux. `brain-worker.ts` reports `ocrAvailable: false` and a clear `ocrUnavailableReason` in status/stats, retains attachments strictly locally (`localOnly: true`), and **never** silently uploads raw attachments to any cloud OCR processor (`shouldUploadRawToCloud: false`).

---

## 4. Child-Process Vault Capture Transport (`MNE-855`, `MNE-860`)

Outside Electron, `utilityProcess` and `MessageChannelMain` are unavailable. The pure Node.js daemon uses:

- **`createNodeChildProcessTransport` (`apps/desktop/src/runtime/node-child-transport.ts`):**
  - Forks Brain and Connector workers via `node:child_process.fork()` with an **explicit environment allowlist** (`DEFAULT_WORKER_ENV_ALLOWLIST`) so arbitrary host secrets (cloud API keys, keyfile paths, database credentials) are never inherited by worker processes.
  - Runs each worker in its isolated per-profile `cwd` and assigns a monotonically increasing `generation` counter.
- **`BoundedCaptureRelay` (`apps/desktop/src/runtime/node-child-transport.ts`):**
  - Strictly bound to one `(profileId, brainGeneration, connectorGeneration)` tuple.
  - Enforces configurable `maxOutstandingRequests` (default `32`) and `maxOutstandingBytes` (default `16 MiB`) **before** queueing; overflow immediately returns a `429` / `vault_capture_backpressure` error so the Connector preserves its capture cursor without unbounded memory growth.
  - Rejects requests from stale Connector generations and drops late replies from stale Brain generations (`droppedStaleRepliesCount`).
  - Immediately clears and rejects all pending requests on worker exit so cursors only advance after durable Brain commit acknowledgement.
  - Logs zero message bodies, payloads, or attachment bytes.

---

## 5. Stale-Clock Cold-Boot Trusted Time-Sync Gating (`MNE-855`, `MNE-860`)

Hosts without a battery-backed real-time clock (e.g., Raspberry Pi 5 without RTC battery after power outage) may cold-boot with system time set to epoch `1970-01-01` or an older image build date.

- **`TrustedTimeGate` (`apps/desktop/src/runtime/trusted-time-gate.ts`):**
  - Rejects any system clock earlier than the build plausibility floor (`DEFAULT_TRUSTED_TIME_FLOOR_MS = 2026-01-01T00:00:00Z`).
  - Supports external time-sync verification (`timeSyncProbe`, including `createHttpDateTimeSyncProbe` or `systemd-timesyncd` / `chrony` status probes) with a default maximum skew tolerance of `120s`.
  - While the clock is untrusted, `TrustedTimeGate` **blocks** `tls`, `cert_change`, and `writer_lease` acquisition (`TrustedTimeError("clock_untrusted")`), preventing spurious certificate rejections and lease-expiry corruption.
  - **`local_console_recovery` remains permitted** so operators can always inspect status, repair NTP/network settings, or recover keys locally.
  - Once clock time recovers above the floor and external verification succeeds, gated operations resume cleanly without restart corruption.

---

## 6. Signed macOS Single-Bundle Embedded Daemon Helper Architecture (`MNE-856`)

To support always-on background operation on macOS without breaking single-user desktop functionality or Apple TCC privacy grants:

1. **Single-Bundle Packaging:**
   - The headless daemon binary/script is embedded inside the signed, notarized `Mnevie Brain.app` bundle (`Contents/Helpers/` or `Contents/Resources/app.asar.unpacked/`), signed with the same Developer ID certificate and Team ID as the main Electron application.
   - Registered as a login item via **`SMAppService.loginItem` / `SMAppService.agent`** (macOS 13+) rather than legacy unsigned `launchd` plists pointing to external scripts.
2. **Preservation of Single-User Electron Path:**
   - Single-user macOS desktop users keep the full interactive Electron application (`runtimeMode: "single_user"`, `hostKind: "desktop"`), preserving Apple Messages, Google Messages, Apple Vision OCR, and native macOS Contacts sync (`shouldEnableMacOsContactsSync`).
   - In multi-profile `"family"` mode or `"headless"` mode, single-user OS-bound connectors (`apple-messages`, `google-messages`) and native macOS Contacts sync are deterministically disabled across startup and broker reconfiguration (`MNE-861`).
3. **TCC Full Disk Access (FDA) & Contacts Inheritance Verification Procedure:**
   - **Precondition:** Sign and notarize `Mnevie Brain.app` (including embedded helper) with Developer ID + Hardened Runtime (`codesign --verify --deep --strict`, `spctl --assess --type execute`).
   - **Step 1 (FDA Grant):** Grant Full Disk Access to `Mnevie Brain.app` in *System Settings -> Privacy & Security -> Full Disk Access*.
   - **Step 2 (Contacts Grant):** Grant Contacts access when prompted in single-user desktop mode.
   - **Step 3 (Helper Launch):** Start the embedded helper via `SMAppService` and verify `tccutil` / audit log attributes access to the parent signed bundle identifier (`com.mnevie.messaging-connector`) without triggering duplicate TCC entries or Keychain ACL dialogs.
   - **Step 4 (Mode Boundary Check):** Verify that switching the daemon to `runtimeMode = "family"` or `hostKind = "headless"` never invokes macOS Contacts sync or Apple Messages reads even when FDA/Contacts TCC grants exist on the host.

---

## 7. Published Numerical A12 Pass/Fail Budgets (`MNE-859`)

Workload profile for all A12 acceptance tests:
- **Embeddings:** `768d` Matryoshka-truncated `Int8`-quantized embeddings + `FTS5` lexical index per profile vault (ChaCha20-encrypted `vault.sqlite`), up to 100k vectors per active profile (baseline) / 50k–100k per profile (ceiling).
- **Active Channels per Profile:** WhatsApp (linked device via Baileys child process) + Hosted Email (encrypted pending inbox).
- **Burst & Steady-State Mix:** Continuous live capture across all profiles plus concurrent hybrid search queries and compaction/extraction cycles.

### 7.1 A12 Pass/Fail Budget Table (6-Profile Baseline vs. 10-Profile Ceiling)

| Metric | 6-Profile Baseline (Pass Threshold) | 10-Profile Ceiling (Pass Threshold) | Hard Failure Condition |
|---|---:|---:|---|
| **Per-Profile Capture Lag (p95)** | `<= 5.0 s` | `<= 5.0 s` | Any profile `> 5.0 s` p95 |
| **Hybrid Search Latency (p95)** | `<= 25 ms` | `<= 45 ms` | Exceeds p95 threshold |
| **Action / Intake Processing Latency (p95, excl. LLM RTT)** | `<= 250 ms` | `<= 500 ms` | Exceeds p95 threshold |
| **Live Queue Age (p95)** | `<= 10 s` | `<= 20 s` | Unbounded growth or `> threshold` |
| **Total Host Peak RSS (Daemon + All Profile Workers)** | `<= 3.5 GiB` | `<= 6.5 GiB` | OOM kill or `> threshold` |
| **Sustained Host CPU Utilization (Steady State)** | `<= 45%` of host cores | `<= 75%` of host cores | Thermal throttle / sustained `> 90%` |
| **Disk Growth Rate (Encrypted Vault + WAL per 10k msgs/profile)** | `<= 25 MiB` (incl. `768d` Int8 + FTS5) | `<= 25 MiB` per profile | Unbounded WAL / checkpoint stall |
| **Bounded Capture Relay Backpressure / Retries** | `< 1%` retried, `0` dropped | `< 2%` retried, `0` dropped | Any dropped event or stalled cursor |
| **Lost Committed Evidence** | **`0`** | **`0`** | Any committed evidence missing after restart/kill |
| **Cross-Profile Data / Secret / Session Disclosures** | **`0`** | **`0`** | Any cross-profile read, key unwrap, or cursor leak |
| **Starved Profiles (0 progress over 60s under load)** | **`0`** | **`0`** | Any profile starved by noisy neighbor |

### 7.2 Supported Target Host Matrix

| Host Class | Reference Hardware | Minimum Specs | Supported Profile Tier | Notes |
|---|---|---|---|---|
| **Mini PC (x86_64)** | Intel N100 / N150 | 4 cores, 8 GiB RAM (16 GiB for 10 profiles), NVMe/SSD | **6-profile baseline** (8 GiB) / **10-profile ceiling** (16 GiB) | Linux `systemd` or Docker with `0600` external keyfile |
| **SBC (arm64)** | Raspberry Pi 5 (8 GiB) | 4 cores Cortex-A76, 8 GiB RAM, NVMe/USB3 SSD (no SD card for vault WAL) | **6-profile baseline** | Requires `TrustedTimeGate` (unless RTC battery installed) |
| **Desktop / Always-On Mac** | Mac mini (Apple Silicon M1–M4) | 8+ cores, 16 GiB unified memory, SSD | **6-profile baseline** & **10-profile ceiling** | Single-bundle signed daemon helper via `SMAppService` + Keychain |
| **Supported NAS** | x86_64 / arm64 NAS (Synology DSM 7.2+, TrueNAS SCALE, Unraid) | 4+ cores, 8–16 GiB RAM, SSD volume for SQLite WAL | **6-profile baseline** (8 GiB) / **10-profile ceiling** (16 GiB) | Docker with external `0600` keyfile mounted outside data volume |

### 7.3 Recorded Platform Exclusions

The following configurations are **explicitly excluded and unsupported** for production multi-profile / headless deployments:
1. **32-bit architectures** (`armv7l`, `ia32`, `x86`): unsupported by Node.js 22 native prebuilds and Wasm memory budgets.
2. **Low-RAM SBCs (`< 4 GiB` RAM, e.g., Raspberry Pi 3 / Pi Zero / 2 GiB containers):** insufficient RSS headroom for multi-profile encrypted SQLite + Wasm SIMD128 vector hydration.
3. **Network filesystems for active SQLite Vault WAL** (NFSv3/v4, SMB/CIFS mounts for `vault.sqlite`): POSIX byte-range locking and `fsync` semantics risk SQLite WAL corruption; active vaults must reside on local SSD/NVMe storage.
4. **SD-card-only storage for multi-profile deployments:** excessive write amplification from `synchronous = FULL` WAL commits causes severe latency spikes and premature card wear.
5. **Single-user OS-coupled connectors in headless or multi-profile family mode:** Apple Messages (`apple-messages`), Google Messages (`google-messages`), and native macOS Contacts sync are strictly restricted to `runtimeMode === "single_user"` AND `hostKind === "desktop"` on their supported OSes (ADR 008 §3.5).
6. **Plaintext / ephemeral secret stores in production:** running with `createNodeTestFileSecretStore`, `createInMemorySecretStore`, or keyfiles inside `dataDir` / with permissions looser than `0600` is rejected at startup.
