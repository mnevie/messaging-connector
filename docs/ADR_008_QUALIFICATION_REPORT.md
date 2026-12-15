# ADR 008 Household Qualification & Acceptance Report (`MNE-877`)

**Version:** `0.3.0`  
**Date:** `2026-12-15`  
**Branch:** `feat/mne-860-adr008-headless-multi-user`  
**Binding Budget Reference:** [`docs/ADR_008_PHASE_0_FEASIBILITY_AND_BUDGETS.md`](./ADR_008_PHASE_0_FEASIBILITY_AND_BUDGETS.md)

---

## 1. Executive Summary

This report records the automated ADR 008 acceptance suite (**`A1`–`A15`**) and the **A12 Sustained Household Load** qualification results measured locally at both the **6-profile baseline** and **10-profile ceiling**, alongside the remaining physical 72-hour multi-host soak protocol required on target appliance hardware prior to general availability.

- **Automated Acceptance Suite (`A1`–`A15`):** **PASS** (`apps/desktop/src/daemon/adr008-acceptance.test.ts`, `forward-only-updater.test.ts`, `embedded-daemon-shell.test.ts`)
- **Automated Local A12 Qualification (6 Profiles, 15s, 10k `768d` Int8 vectors/profile):** **PASS** (11/11 budgets met)
- **Automated Local A12 Qualification (10 Profiles, 15s, 10k `768d` Int8 vectors/profile):** **PASS** (11/11 budgets met)
- **Physical 72-Hour Multi-Host Hardware Soak (`--duration-seconds 259200`):** **Pending physical hardware execution** (command & acceptance criteria documented in §4).

---

## 2. Automated Acceptance Matrix (`A1`–`A15`)

| ID | Acceptance Criterion | Verification Suite | Result |
|---|---|---|:---:|
| **A1** | Unattended headless boot without GUI, exclusive daemon lock, fail-closed `0600` external keyfile, zero production test fallbacks, `TrustedTimeGate` cold-boot gating | `adr008-acceptance.test.ts`, `phase0-feasibility.test.ts`, `smoke:headless` | PASS |
| **A2** | Legacy single-user data migration (`runLegacySingleUserMigration`) with crash-safe journal & intact ChaCha20 encrypted vault | `adr008-acceptance.test.ts`, `profile-store.test.ts` | PASS |
| **A3** | Multi-profile isolation (10-profile ceiling, 11th rejected, path traversal & symlink escape rejected, AAD-bound per-profile key unwrap, connector DEK denial) | `adr008-acceptance.test.ts`, `profile-store.test.ts` | PASS |
| **A4** | Capability matrix gating (`single_user` vs `family`, `desktop` vs `headless`; Apple Messages/Native Contacts/Google Messages disabled in family/headless; WhatsApp enabled on Linux/headless) | `adr008-acceptance.test.ts`, `phase1-runtime.test.ts` | PASS |
| **A5** | First-boot LAN claim flow (single-use claim code, brute-force lockouts, claim race safety) + Ed25519 appliance identity keypair | `adr008-acceptance.test.ts`, `appliance-tls-claim.test.ts` | PASS |
| **A6** | `*.mnevie.direct` HTTPS ACME DNS-01 TLS lifecycle, RFC 1918 LAN IP validation, DNS rebinding check, `--trusted-origin` loopback fallback | `adr008-acceptance.test.ts`, `appliance-tls-claim.test.ts` | PASS |
| **A7** | `__Host-mnevie_session` strict cookies, Host/Origin isolation against sibling `*.mnevie.direct`, idle timeout ignoring polls, immediate lock/switch revocation | `adr008-acceptance.test.ts`, `sessions-and-auth.test.ts` | PASS |
| **A8** | Single-user desktop shell private-pipe (`fd 3`) launch secret, fail-closed peer UID/PID reattach, `powerMonitor` lock/suspend -> `/api/v1/auth/lock`, crash-safe mode transition & boot resume | `adr008-acceptance.test.ts`, `embedded-daemon-shell.test.ts` | PASS |
| **A9** | Role matrix enforcement (`AdminGovernanceManager` + Web API): Box Admin strictly denied private member data/connectors/grants/exports/diagnostics | `adr008-acceptance.test.ts`, `admin-and-local-mcp.test.ts`, `web-api-server.test.ts` | PASS |
| **A10** | Invitations, staged enrollment, role transfer, immediate removal + erasure, and local-console-only last-admin succession (`consoleRecoverLastAdmin`) | `adr008-acceptance.test.ts`, `admin-and-local-mcp.test.ts` | PASS |
| **A11** | Daemon-hosted loopback Local MCP (`single_user` only, persistent suspend across restart, immediate token revocation, full teardown & grant revocation on family switch) | `adr008-acceptance.test.ts`, `admin-and-local-mcp.test.ts` | PASS |
| **A12** | Multi-profile resource coordination (round-robin fairness, max-1 concurrent backfill, `< 1 GiB` disk capture fence without cursor advance, isolated quarantine, bounded capture relay 429) & sustained household load | `adr008-acceptance.test.ts`, `household-load-qualification.mjs` | PASS |
| **A13** | Streaming encrypted vault backup export & staged multipart point-in-time restore with step-up auth & device-switch handoff | `adr008-acceptance.test.ts`, `web-api-server.test.ts` | PASS |
| **A14** | Role-scoped redacted admin diagnostics/export (zero emails, paths, `boundUserId`, message counts, or connector IDs) & content-free SSE hints with live revalidation | `adr008-acceptance.test.ts`, `web-api-server.test.ts` | PASS |
| **A15** | Electron-free independent forward-only updater (`ForwardOnlyUpdater`): Ed25519 signature + SHA-256 verification, downgrade/tamper/incompatible rejection, UTC maintenance windows, graceful drain, and automatic forward-only recovery from a broken daemon release | `adr008-acceptance.test.ts`, `forward-only-updater.test.ts` | PASS |

---

## 3. A12 Automated Local Qualification Results

Executed via `node apps/desktop/scripts/household-load-qualification.mjs` on an Apple Silicon macOS host (`darwin/arm64`, 15 cores, 24 GiB RAM, Node `v24.18.0`), running concurrent real **ChaCha20-encrypted SQLite vaults** (`better-sqlite3-multiple-ciphers`, `WAL`, `synchronous = FULL`, `FTS5`), **10,000 `768d` Int8 Wasm SIMD128 vectors per profile** (60k total vectors in 6-profile run; 100k total vectors in 10-profile run), synthetic WhatsApp + hosted Email capture batches, competing historical backfill requests, realistic 16 KiB attachments, scheduled encrypted `VACUUM INTO` backups, inference throttle simulation, and simultaneous profile restarts.

### 3.1 Measured Metrics vs. Phase 0 Budgets

| Metric | 6-Profile Baseline (15s Measured) | 6-Profile Budget | 10-Profile Ceiling (15s Measured) | 10-Profile Budget | Status |
|---|---:|---:|---:|---:|:---:|
| **Per-Profile Capture Lag (p95)** | `4.00 ms` | `<= 5,000 ms` | `4.00 ms` | `<= 5,000 ms` | PASS |
| **Hybrid Search Latency (p95, `768d` Int8 SIMD128 + FTS5)** | `1.41 ms` | `<= 25 ms` | `1.13 ms` | `<= 45 ms` | PASS |
| **Intake / Action Processing Latency (p95)** | `0.80 ms` | `<= 250 ms` | `0.54 ms` | `<= 500 ms` | PASS |
| **Live Queue Age (p95)** | `3.00 ms` | `<= 10,000 ms` | `3.00 ms` | `<= 20,000 ms` | PASS |
| **Total Host Peak RSS** | `258.88 MiB` | `<= 3,584 MiB` | `338.05 MiB` | `<= 6,656 MiB` | PASS |
| **Disk Growth / 10k msgs / profile** | `10.84 MiB` | `<= 25 MiB` | `10.85 MiB` | `<= 25 MiB` | PASS |
| **Bounded Capture Relay Retries / Dropped** | `0.000%` / `0` | `< 1.0%` / `0` | `0.000%` / `0` | `< 2.0%` / `0` | PASS |
| **Max Concurrent Historical Backfills** | `1` | `<= 1` | `1` | `<= 1` | PASS |
| **Lost Committed Evidence (incl. simultaneous restarts)** | `0` | `0` | `0` | `0` | PASS |
| **Cross-Profile Data / Key / Search Disclosures** | `0` | `0` | `0` | `0` | PASS |
| **Starved Profiles** | `0` | `0` | `0` | `0` | PASS |

### 3.2 Run Volume Summary

| Workload Dimension | 6-Profile Run (15s) | 10-Profile Run (15s) |
|---|---:|---:|
| Active Encrypted Vaults / Unique 256-bit DEKs | 6 | 10 |
| Hydrated `768d` Int8 Vectors (Wasm SIMD128) | 60,000 | 100,000 |
| Committed Live + Backfill Evidence Events | 5,756 | 8,886 |
| Hybrid Searches Executed (Vector + FTS5) | 921 | 867 |
| Local Attachments Stored (`0600`) | 690 | 1,080 |
| Scheduled Encrypted Backups Completed | 6 | 10 |
| Simultaneous Mid-Run Profile Restarts | 6 | 10 |
| Simulated Inference Throttle Pauses | 36 | 34 |

---

## 4. Scope Boundary: Local Automated Runs vs. 72-Hour Physical Multi-Host Soak

The automated local qualification runs above verify functional correctness, real ChaCha20 SQLite + Wasm SIMD128 latency/memory/disk envelopes, backfill concurrency caps, restart durability, and cross-profile isolation inside CI/developer environments.

The following dimensions **cannot** be substituted by a 15-second developer laptop run and **must** be executed on physical target hardware before marking GA hardware sign-off complete:

| Verification Dimension | Automated Local Run (Completed) | 72-Hour Physical Multi-Host Soak (Hardware Gate) |
|---|---|---|
| Per-profile ChaCha20 SQLite + `768d` Int8 Wasm SIMD128 search/write latency | Measured (15s, 10k vecs/profile) | Execute at `100,000` vecs/profile for `259,200s` (72h) |
| Long-horizon memory leak & RSS plateau detection | Short-window RSS verified | Verify flat 72h RSS trend (`<= 3.5 GiB` / `<= 6.5 GiB`) |
| Thermal throttling & sustained CPU ceiling (`<= 45%` / `<= 75%`) | Not applicable on desktop dev host | Measure under passive/compact cooling on N100/N150 & RPi 5 |
| Flash/NVMe WAL write amplification & checkpoint stability | Verified across 15s + restart | Measure 72h SMART/IOPS & WAL growth on target SSDs |
| Real LAN `*.mnevie.direct` ACME DNS-01 + DHCP IP churn + router DNS rebinding | Unit/mocked in A6 | Verify on physical home routers & real Let's Encrypt staging/prod |
| RTC-less cold-boot NTP recovery | Mocked clock in A1 | Power-cycle physical Raspberry Pi 5 without RTC battery |

### Physical Hardware Soak Command
Run on each target host class (Intel N100/N150, Raspberry Pi 5 8 GiB, Mac mini Apple Silicon, and x86_64/arm64 NAS with SSD volume):
```bash
# 6-profile baseline 72-hour soak (100k vectors/profile)
node apps/desktop/scripts/household-load-qualification.mjs \
  --profiles 6 \
  --duration-seconds 259200 \
  --vectors-per-profile 100000 \
  --json-out ./soak-6p-72h.json \
  --md-out ./soak-6p-72h.md

# 10-profile ceiling 72-hour soak (16 GiB RAM hosts)
node apps/desktop/scripts/household-load-qualification.mjs \
  --profiles 10 \
  --duration-seconds 259200 \
  --vectors-per-profile 100000 \
  --json-out ./soak-10p-72h.json \
  --md-out ./soak-10p-72h.md
```

---

## 5. Hardware Sizing Guide

| Household Size | Recommended Tier | Minimum Host Spec | Storage | Expected Steady-State RSS |
|---|---|---|---|---|
| **1–2 members** (Single-user or small household) | Baseline | 4 cores, 8 GiB RAM (Mac mini / N100 / RPi 5) | Local SSD / NVMe (`>= 32 GiB` free) | `~150–450 MiB` (incl. worker processes) |
| **3–6 members** (6-profile baseline) | Baseline | 4 cores, 8 GiB RAM (Intel N100/N150, RPi 5 8 GiB, Mac mini, NAS) | Local SSD / NVMe (`>= 64 GiB` free) | `<= 3.5 GiB` peak budget |
| **7–10 members** (10-profile ceiling) | Ceiling | 4–8 cores, **16 GiB RAM** (Intel N100/N150 16 GiB, Mac mini 16 GiB, NAS 16 GiB) | Local NVMe / SSD (`>= 128 GiB` free) | `<= 6.5 GiB` peak budget |
