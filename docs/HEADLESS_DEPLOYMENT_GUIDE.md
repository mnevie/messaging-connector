# Mnevie Brain Headless & Multi-User Deployment Guide (ADR 008)

**Version:** `0.3.0`  
**Supported Architectures:** `linux/amd64`, `linux/arm64`, `darwin/arm64`  
**Distribution:** Electron-free `mnevie-brain-headless` + independent `mnevie-brain-updater`

---

## 1. Overview & Supported Hardware

`mnevie-brain-headless` runs the full Mnevie Personal Brain daemon on pure Node.js (`>= 22.12.0`) with **zero Electron runtime dependencies**. Each household member gets a strictly isolated profile directory, ChaCha20-encrypted SQLite vault (`better-sqlite3-multiple-ciphers` + `FTS5` + `768d` Int8 Wasm SIMD128 vector search), dedicated Brain and Connector child processes, and per-profile wrapping keys.

| Profile Tier | Max Profiles | Recommended Hardware | Minimum RAM | Storage Requirement |
|---|---:|---|---|---|
| **Baseline** | Up to **6 profiles** | Intel N100/N150 mini PC, Raspberry Pi 5, NAS, Mac mini | **8 GiB** | Local NVMe / SATA / USB3 SSD |
| **Ceiling** | Up to **10 profiles** (hard limit) | Intel N100/N150 (16 GiB), Mac mini (16 GiB), NAS (16 GiB) | **16 GiB** | Local NVMe / SSD |

### Explicitly Unsupported Configurations
- **32-bit CPUs** (`armv7l`, `ia32`, `x86`) or `< 4 GiB` RAM containers/SBCs.
- **Network filesystems** (NFS, SMB/CIFS) for active `/var/lib/mnevie-brain` SQLite WAL storage (POSIX lock & `fsync` hazards).
- **SD-card-only storage** for multi-profile vaults (`synchronous = FULL` WAL write amplification).
- **Single-user OS-coupled connectors** (Apple Messages, Native Contacts, Google Messages) and Local MCP in `family` or `headless` mode.
- **Mounting `/var/run/docker.sock`** inside the Brain container.

---

## 2. External Master Key Provisioning (Fail-Closed)

Production installations **refuse** plaintext JSON stores, in-memory fallbacks, or keyfiles located inside `MNEVIE_DATA_DIR`. If an existing encrypted vault is present and the master key is missing, unreadable, or has permissions looser than `0600`, the daemon **fails closed** and never silently regenerates keys.

### Option A: Docker External Keyfile (`0600`, Mounted Read-Only Outside Data Volume)
```bash
sudo install -d -m 0700 -o 10001 -g 10001 /etc/mnevie /var/lib/mnevie-brain
openssl rand -base64 32 | sudo tee /etc/mnevie/master.key >/dev/null
sudo chown 10001:10001 /etc/mnevie/master.key
sudo chmod 0600 /etc/mnevie/master.key
```
Mount `/etc/mnevie/master.key:/run/secrets/mnevie-master.key:ro` and set `MNEVIE_KEYFILE_PATH=/run/secrets/mnevie-master.key`.

### Option B: Linux `systemd` Encrypted Credentials (`LoadCredentialEncrypted=`)
```bash
sudo install -d -m 0700 /etc/mnevie
openssl rand -base64 32 | sudo systemd-creds encrypt --name=mnevie-master-key - /etc/mnevie/mnevie-master-key.cred
sudo chmod 0400 /etc/mnevie/mnevie-master-key.cred
```
The daemon reads `$CREDENTIALS_DIRECTORY/mnevie-master-key` via `LinuxSystemdCredentialKeyProvider` and verifies file ownership and `0400`/`0600` mode.

### Option C: macOS Keychain (`launchd` / Mac mini)
Store the installation wrapping key in the system/login Keychain under service `com.mnevie.brain.master-key` and configure `--key-provider macos_keychain`. Ensure the Keychain is unlocked for unattended boot or use a dedicated Keychain ACL for the signed bundle.

---

## 3. Docker Deployment

### Primary Household Appliance (`network_mode: host`)
Use [`deploy/headless/docker-compose.yml`](../deploy/headless/docker-compose.yml) on Linux mini PCs, Raspberry Pi 5, and NAS appliances:
```bash
docker compose -f deploy/headless/docker-compose.yml up -d
```
- Uses `network_mode: host` so `*.mnevie.direct` automatically detects the host's primary RFC 1918 private LAN IPv4 address and supports optional mDNS discovery.
- Runs as non-root UID/GID `10001:10001` with `read_only: true`, `cap_drop: [ALL]`, and `no-new-privileges:true`.
- Mounts persistent data at `/var/lib/mnevie-brain` (local SSD volume) and the external keyfile read-only at `/run/secrets/mnevie-master.key`.
- **Never** mounts `/var/run/docker.sock` inside the Brain container.

### Reverse-Proxy Fallback (`--trusted-origin` behind Tailscale Serve / Caddy)
When `network_mode: host` is unavailable or you prefer terminating TLS on Tailscale Serve or Caddy, use [`deploy/headless/docker-compose.trusted-origin.yml`](../deploy/headless/docker-compose.trusted-origin.yml):
```bash
export MNEVIE_TRUSTED_ORIGIN="https://brain.example.ts.net"
docker compose -f deploy/headless/docker-compose.trusted-origin.yml up -d
```
- The daemon binds strictly to `127.0.0.1:8443` and validates `Host`, `Origin`, and `__Host-mnevie_session` cookies against `MNEVIE_TRUSTED_ORIGIN`.
- Desktop loopback auto-auth is strictly forbidden on `--trusted-origin` listeners.

---

## 4. Native Linux (`systemd`) & macOS (`launchd`)

### Linux `systemd`
1. Create system users and directories:
   ```bash
   sudo useradd --system --home-dir /var/lib/mnevie-brain --shell /usr/sbin/nologin mnevie
   sudo useradd --system --no-create-home --shell /usr/sbin/nologin --groups mnevie mnevie-updater
   sudo install -d -m 0700 -o mnevie -g mnevie /var/lib/mnevie-brain
   sudo install -d -m 0750 -o mnevie -g mnevie /var/lib/mnevie-brain/state
   ```
2. Install the service units from `deploy/headless/systemd/`:
   - `mnevie-brain.service` — hardened daemon (`LoadCredentialEncrypted=`, `ProtectSystem=strict`, `NoNewPrivileges=true`).
   - `mnevie-brain-updater.service` + `mnevie-brain-updater.timer` — independent minimal forward-only updater (does **not** have access to `mnevie-master-key`!).
   - For Docker hosts, install `mnevie-brain-docker-updater.service` on the host so image pulls and container recreation stay strictly outside the Brain container.
3. Enable and start:
   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now mnevie-brain.service mnevie-brain-updater.timer
   ```

### macOS `launchd` (Unattended Mac mini)
Copy [`deploy/headless/launchd/com.mnevie.brain.headless.plist`](../deploy/headless/launchd/com.mnevie.brain.headless.plist) and [`com.mnevie.brain.updater.plist`](../deploy/headless/launchd/com.mnevie.brain.updater.plist) to `/Library/LaunchDaemons/` (owned by `root:wheel`, mode `0644`) and load them with `launchctl bootstrap system`.

> **macOS Desktop Single-Bundle Mode:** Interactive macOS desktop installations use the single signed `Mnevie Brain.app` bundle containing `Contents/Library/LaunchAgents/com.mnevie.brain.daemon.plist` (`SMAppService`) so Full Disk Access and Contacts TCC grants remain bound to one Developer ID bundle while still allowing runtime switching to `family` mode.

---

## 5. `*.mnevie.direct` HTTPS TLS & Router DNS-Rebinding Guidance

- Each claimed appliance generates a local Ed25519 identity keypair and provisions a unique `<appliance-id>.mnevie.direct` hostname pointing to its private RFC 1918 LAN IPv4 address, with automated ACME DNS-01 Let's Encrypt certificates stored under `<baseDir>/host-tls/`.
- **Router DNS-Rebinding Protection:** Some consumer routers (OpenWrt `dnsmasq`, pfSense/OPNsense Unbound, UniFi, FRITZ!Box, Pi-hole) strip DNS `A` responses that resolve to private RFC 1918 LAN ranges.
  - The daemon runs an automatic DNS-rebinding diagnostic check and surfaces a clear warning in **Updates & Diagnostics** if `<appliance-id>.mnevie.direct` fails to resolve to the host's local LAN IP.
  - **Fix:** Add `mnevie.direct` to your router's DNS rebinding exception list (e.g., `rebind-domain-ok=/mnevie.direct/` in dnsmasq, or `private-domain: "mnevie.direct"` in Unbound), **or** deploy behind Tailscale Serve / Caddy using `--trusted-origin`.
- **Stale-Clock Cold-Boot Protection (Raspberry Pi 5 without RTC):** On hosts without a battery-backed RTC, `TrustedTimeGate` blocks TLS certificate issuance/renewal and cloud writer leases until system time passes the plausibility floor and NTP sync completes (`systemd-timesyncd` / `chrony`), while keeping local console recovery accessible.

---

## 6. Profile Limits, Role Separation & Backups

- **10-Profile Hard Limit:** Family mode enforces a maximum of **10 profiles** (including active slot reservations during staged enrollment). Attempting to create an 11th profile is rejected with `max_profiles_reached`.
- **Role Privacy Boundary:** Box Admins can view coarse host health, resource utilization, backup outcomes (`succeeded` / `failed` / `not_configured`), start/stop/restart profile runtimes, invite or remove members, configure LAN/updates, and transfer admin role — and are **strictly blocked** from reading any other member's memories, messages, contacts, connectors, AI grants, vault exports/restores, or private diagnostics.
- **Backups:**
  - Members export encrypted point-in-time vault archives via streaming HTTP (`POST /api/v1/me/backups/export`, requiring step-up auth) and restore via staged multipart upload (`POST /api/v1/me/backups/restore/stage` -> inspect -> `commit`).
  - Also back up `/etc/mnevie/master.key` (or your `systemd-creds` / Keychain recovery copy) separately from `/var/lib/mnevie-brain` so a host disk failure can be recovered cleanly.

---

## 7. Independent Forward-Only Automatic Updates

`mnevie-brain-updater` runs as a **separate, minimal process** independent of `mnevie-brain`:
1. **Cryptographic & Compatibility Verification:** Verifies the pinned Ed25519 release manifest signature, artifact SHA-256 digest and byte size, target OS/arch (`linux/amd64`, `linux/arm64`, `darwin/arm64`), `protocolVersion`, and `minCompatibleSchemaVersion`. Unsigned, tampered, wrong-platform, incompatible, or downgrade manifests are rejected before touching live state.
2. **Maintenance Windows:** Respects the Box Admin's UTC maintenance window (`<baseDir>/state/update-window.json`). Updates outside the window are deferred and counted as missed windows in `<baseDir>/state/updater-status.json`.
3. **Graceful Drain:** Before swapping releases, the updater drains active captures/jobs, flushes cursors, releases cloud writer leases, checkpoints SQLite WALs, swaps the release atomically, starts the new daemon, and verifies startup health.
4. **Zero-Rollback Forward-Only Recovery:** There is **no** downgrade/rollback state machine. If a broken daemon release crashes or fails startup health checks, the independent updater stays healthy, records the sanitized failure report in `<baseDir>/state/updater-status.json` (visible in **Updates & Diagnostics**), and automatically pulls and boots the next strictly newer signed fixed release once published.

---

## 8. Local Console Last-Admin Recovery

If the sole Box Admin loses access to their Mnevie Cloud account or device, promoting another member to Box Admin is **strictly forbidden over HTTP, WebSocket, MCP, or remote RPC**. Recovery requires direct physical or SSH host console access to `MNEVIE_DATA_DIR`:
1. Stop or access the host shell as the appliance operator with read/write access to `/var/lib/mnevie-brain`.
2. Acquire the local console capability (`acquireLocalConsoleCapability("/var/lib/mnevie-brain")`) via the local CLI recovery flow (`AdminGovernanceManager.consoleRecoverLastAdmin(...)`).
3. Verify the target member profile ID and confirm promotion. The promotion is recorded in the append-only host audit log (`<baseDir>/audit/audit.ndjson`) and immediately takes effect on the promoted member's next session.
