import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import Database from "better-sqlite3-multiple-ciphers";
import { getPlatformKind } from "@mnevie/connector-kit/platform";
import { HouseholdResourceCoordinator } from "../dist/daemon/resource-coordinator.js";
import { BoundedCaptureRelay } from "../dist/runtime/node-child-transport.js";
import { SystemResourceMonitor } from "../dist/runtime/system-resource-monitor.js";
import {
  createWasmSimdVectorIndex,
  normalizeFloat32,
  quantizeFloat32ToInt8Symmetric,
} from "../dist/runtime/vector-math.js";

const DIM = 768;
const MAX_DURATION_SECONDS = 259_200; // 72 hours

function parseArgs(argv) {
  let profiles = 6;
  let durationSeconds = 10;
  let vectorsPerProfile = 4_000;
  let jsonOut = null;
  let mdOut = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--profiles" && next) {
      profiles = Math.max(1, Math.min(10, Number.parseInt(next, 10) || 6));
      i += 1;
    } else if (arg.startsWith("--profiles=")) {
      profiles = Math.max(1, Math.min(10, Number.parseInt(arg.slice("--profiles=".length), 10) || 6));
    } else if (arg === "--duration-seconds" && next) {
      durationSeconds = Math.max(1, Math.min(MAX_DURATION_SECONDS, Number.parseInt(next, 10) || 10));
      i += 1;
    } else if (arg.startsWith("--duration-seconds=")) {
      durationSeconds = Math.max(
        1,
        Math.min(MAX_DURATION_SECONDS, Number.parseInt(arg.slice("--duration-seconds=".length), 10) || 10),
      );
    } else if (arg === "--vectors-per-profile" && next) {
      vectorsPerProfile = Math.max(200, Math.min(100_000, Number.parseInt(next, 10) || 4_000));
      i += 1;
    } else if (arg.startsWith("--vectors-per-profile=")) {
      vectorsPerProfile = Math.max(
        200,
        Math.min(100_000, Number.parseInt(arg.slice("--vectors-per-profile=".length), 10) || 4_000),
      );
    } else if (arg === "--json-out" && next) {
      jsonOut = path.resolve(next);
      i += 1;
    } else if (arg === "--md-out" && next) {
      mdOut = path.resolve(next);
      i += 1;
    }
  }

  return { profiles, durationSeconds, vectorsPerProfile, jsonOut, mdOut };
}

function nextRand(state) {
  let x = state >>> 0;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  return x >>> 0;
}

function makeUnitVector(dim, seed) {
  let state = seed >>> 0;
  const raw = new Float32Array(dim);
  for (let d = 0; d < dim; d += 1) {
    state = nextRand(state);
    raw[d] = (state / 0xffffffff) * 2 - 1;
  }
  return normalizeFloat32(raw);
}

function percentile(samples, p) {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function openEncryptedVault(dbPath, dekHex, readonly = false) {
  const db = new Database(dbPath, readonly ? { readonly: true } : undefined);
  db.pragma("cipher = 'chacha20'");
  db.pragma(`key = "x'${dekHex}'"`);
  if (!readonly) {
    db.pragma("temp_store = MEMORY");
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = FULL");
  }
  const qc = db.pragma("quick_check(1)", { simple: true });
  assert.equal(qc, "ok", `ChaCha20 vault integrity check failed for ${dbPath}`);
  return db;
}

function getDbTotalBytes(dbPath) {
  let bytes = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    const p = `${dbPath}${suffix}`;
    if (fs.existsSync(p)) {
      bytes += fs.statSync(p).size;
    }
  }
  return bytes;
}

function getBudgets(profileCount) {
  const isCeiling = profileCount > 6;
  return {
    tier: isCeiling ? "10-profile ceiling" : "6-profile baseline",
    captureLagP95MsMax: 5_000,
    hybridSearchP95MsMax: isCeiling ? 45 : 25,
    processingLatencyP95MsMax: isCeiling ? 500 : 250,
    liveQueueAgeP95MsMax: isCeiling ? 20_000 : 10_000,
    peakRssMiBMax: isCeiling ? 6_656 : 3_584,
    diskGrowthPer10kMsgsMiBMax: 25,
    retryRatePercentMax: isCeiling ? 2.0 : 1.0,
    maxConcurrentBackfillsMax: 1,
    droppedEventsMax: 0,
    lostCommittedEvidenceMax: 0,
    crossProfileDisclosuresMax: 0,
    starvedProfilesMax: 0,
  };
}

function buildMarkdownReport(report) {
  const b = report.budgets;
  const m = report.metrics;
  const row = (label, measured, budget, pass) =>
    `| ${label} | ${measured} | ${budget} | ${pass ? "PASS" : "FAIL"} |`;

  return [
    `# A12 Household Load Qualification Run (${report.config.profiles} Profiles, ${report.config.durationSeconds}s)`,
    "",
    `- **Generated:** ${report.generatedAt}`,
    `- **Host:** ${report.host.platform}/${report.host.arch}, Node ${report.host.nodeVersion}, ${report.host.cpuCores} cores, ${report.host.totalRamGiB} GiB RAM`,
    `- **Tier:** ${b.tier}`,
    `- **Vectors / Profile:** ${report.config.vectorsPerProfile} (${DIM}d Int8 Wasm SIMD128 + ChaCha20 SQLite + FTS5)`,
    `- **Overall Verdict:** **${report.passed ? "PASS" : "FAIL"}**`,
    "",
    "| Metric | Measured | Phase 0 Budget | Status |",
    "|---|---:|---:|:---:|",
    row("Per-Profile Capture Lag (p95)", `${m.captureLagP95Ms} ms`, `<= ${b.captureLagP95MsMax} ms`, report.checks.captureLag),
    row("Hybrid Search Latency (p95)", `${m.hybridSearchP95Ms} ms`, `<= ${b.hybridSearchP95MsMax} ms`, report.checks.hybridSearch),
    row("Intake / Action Processing Latency (p95)", `${m.processingLatencyP95Ms} ms`, `<= ${b.processingLatencyP95MsMax} ms`, report.checks.processingLatency),
    row("Live Queue Age (p95)", `${m.liveQueueAgeP95Ms} ms`, `<= ${b.liveQueueAgeP95MsMax} ms`, report.checks.liveQueueAge),
    row("Total Peak RSS", `${m.peakRssMiB} MiB`, `<= ${b.peakRssMiBMax} MiB`, report.checks.peakRss),
    row("Disk Growth / 10k msgs / profile", `${m.diskGrowthPer10kMsgsMiB} MiB`, `<= ${b.diskGrowthPer10kMsgsMiBMax} MiB`, report.checks.diskGrowth),
    row("Capture Relay Retry Rate / Dropped", `${m.retryRatePercent}% / ${m.droppedEvents} dropped`, `< ${b.retryRatePercentMax}% / 0 dropped`, report.checks.relayReliability),
    row("Max Concurrent Historical Backfills", `${m.maxConcurrentBackfillsObserved}`, `<= ${b.maxConcurrentBackfillsMax}`, report.checks.backfillCap),
    row("Lost Committed Evidence", `${m.lostCommittedEvidence}`, `0`, report.checks.zeroLostEvidence),
    row("Cross-Profile Disclosures", `${m.crossProfileDisclosures}`, `0`, report.checks.zeroCrossProfileDisclosures),
    row("Starved Profiles", `${m.starvedProfiles}`, `0`, report.checks.zeroStarvedProfiles),
    "",
  ].join("\n");
}

async function runQualification() {
  const cfg = parseArgs(process.argv.slice(2));
  const budgets = getBudgets(cfg.profiles);
  const workDir = fs.mkdtempSync(path.join(tmpdir(), `mnevie-a12-p${cfg.profiles}-`));

  let peakRssBytes = process.memoryUsage().rss;
  const sampleRss = () => {
    const rss = process.memoryUsage().rss;
    if (rss > peakRssBytes) peakRssBytes = rss;
  };

  const monitor = new SystemResourceMonitor();
  monitor.applySampleOverride({
    onBattery: false,
    cpuLoadRatio: 0.25,
    memoryPressure: "nominal",
    freeDiskBytes: 40 * 1024 * 1024 * 1024,
  });

  // Always evaluate default 1-backfill concurrency cap (highRamBackfillOptIn: false).
  const coordinator = new HouseholdResourceCoordinator({
    monitor,
    totalMemoryBytes: totalmem(),
    highRamBackfillOptIn: false,
    coldStartStaggerMs: 5,
    maxConcurrentColdStarts: 2,
  });

  const profiles = [];
  const captureLagSamples = [];
  const searchLatencySamples = [];
  const processingLatencySamples = [];
  const queueAgeSamples = [];

  let totalRelayAttempts = 0;
  let totalRelayRetries = 0;
  let droppedEvents = 0;
  let maxConcurrentBackfillsObserved = 0;
  let totalScheduledBackups = 0;
  let totalProfileRestarts = 0;
  let totalAttachmentsStored = 0;
  let inferenceThrottlePauses = 0;
  let crossProfileDisclosures = 0;

  const keywords = [
    "dentist appointment tuesday morning",
    "family dinner reservation friday",
    "flight confirmation boarding pass",
    "grocery oat milk sourdough",
    "pediatric clinic immunization",
    "school soccer practice carpool",
  ];

  try {
    // 1. Initialize staggered encrypted vaults & hydrate 768d Int8 Wasm SIMD128 indices
    for (let p = 0; p < cfg.profiles; p += 1) {
      const profileId = `prof_${p + 1}`;
      const pDir = path.join(workDir, profileId);
      const vaultDir = path.join(pDir, "vault");
      const attachmentsDir = path.join(pDir, "attachments");
      const backupsDir = path.join(pDir, "backups");
      fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(attachmentsDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });

      coordinator.reserveColdStartDelay(profileId);
      const dekHex = crypto.randomBytes(32).toString("hex");
      const dbPath = path.join(vaultDir, "local-vault.sqlite");
      const db = openEncryptedVault(dbPath, dekHex);

      db.exec(`
        CREATE TABLE evidence (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT UNIQUE NOT NULL,
          channel TEXT NOT NULL,
          profile_tag TEXT NOT NULL,
          body TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL
        );
        CREATE TABLE vectors (
          id INTEGER PRIMARY KEY,
          scale REAL NOT NULL,
          vec_i8 BLOB NOT NULL
        );
        CREATE VIRTUAL TABLE evidence_fts USING fts5(
          event_id UNINDEXED,
          profile_tag UNINDEXED,
          body,
          tokenize = 'porter unicode61'
        );
      `);

      // Seed baseline 768d Int8 vectors & FTS5 corpus
      db.pragma("synchronous = OFF");
      const insVec = db.prepare("INSERT INTO vectors (id, scale, vec_i8) VALUES (?, ?, ?)");
      const insEv = db.prepare(
        "INSERT INTO evidence (event_id, channel, profile_tag, body, created_at_ms) VALUES (?, ?, ?, ?, ?)",
      );
      const insFts = db.prepare(
        "INSERT INTO evidence_fts (event_id, profile_tag, body) VALUES (?, ?, ?)",
      );

      const simdIndex = createWasmSimdVectorIndex({
        mode: "int8",
        dim: DIM,
        capacity: cfg.vectorsPerProfile + 2_000,
      });
      const matrix = simdIndex.getInt8View();
      const scales = simdIndex.scales;
      const ids = simdIndex.ids;

      const seedBatch = db.transaction(() => {
        for (let i = 0; i < cfg.vectorsPerProfile; i += 1) {
          const vec = makeUnitVector(DIM, (p + 1) * 1_000_000 + i * 37 + 1);
          const { quantized, scale } = quantizeFloat32ToInt8Symmetric(vec);
          const id = i + 1;
          ids[i] = id;
          scales[i] = scale;
          matrix.set(quantized, i * DIM);
          insVec.run(id, scale, Buffer.from(quantized.buffer, quantized.byteOffset, quantized.byteLength));
          if (i < 500) {
            const eventId = `seed-${profileId}-${id}`;
            const body = `${profileId} seed ${keywords[i % keywords.length]} #${id}`;
            insEv.run(eventId, i % 2 === 0 ? "whatsapp" : "hosted_email", profileId, body, Date.now());
            insFts.run(eventId, profileId, body);
          }
        }
      });
      seedBatch();
      simdIndex.count = cfg.vectorsPerProfile;

      db.pragma("wal_checkpoint(TRUNCATE)");
      db.pragma("synchronous = FULL");
      coordinator.completeColdStart(profileId);
      sampleRss();

      const baselineDbBytes = getDbTotalBytes(dbPath);
      const relay = new BoundedCaptureRelay({
        profileId,
        brainGeneration: 1,
        connectorGeneration: 1,
        maxOutstandingRequests: 32,
        maxOutstandingBytes: 16 * 1024 * 1024,
        sendToBrain: () => true,
        sendToConnector: () => {},
      });

      profiles.push({
        profileId,
        dekHex,
        dbPath,
        attachmentsDir,
        backupsDir,
        db,
        simdIndex,
        relay,
        baselineDbBytes,
        committedIds: new Set(),
        committedLiveCount: 0,
        backfillBatchesDone: 0,
        searchCount: 0,
        nextSeq: 1,
      });
    }

    // Cross-profile encryption isolation check: Profile 1 DEK MUST NOT open Profile 2 vault
    if (profiles.length >= 2) {
      let leaked = false;
      try {
        const probeDb = new Database(profiles[1].dbPath, { readonly: true });
        try {
          probeDb.pragma("cipher = 'chacha20'");
          probeDb.pragma(`key = "x'${profiles[0].dekHex}'"`);
          probeDb.pragma("quick_check(1)", { simple: true });
          leaked = true;
        } finally {
          probeDb.close();
        }
      } catch {
        leaked = false;
      }
      if (leaked) crossProfileDisclosures += 1;
    }

    const queryVectors = Array.from({ length: 12 }, (_, q) => makeUnitVector(DIM, 9_000_000 + q * 113));
    const startMs = performance.now();
    const endMs = startMs + cfg.durationSeconds * 1_000;
    let tick = 0;
    let restartedOnce = false;
    let backedUpOnce = false;

    const commitEvidenceForProfile = (prof, item) => {
      const tProc0 = performance.now();
      const reqId = item.eventId;
      totalRelayAttempts += 1;
      const accepted = prof.relay.forwardRequestFromConnector(
        {
          channel: "mnevie:brain:vault-capture:v1",
          type: "vault_capture_request",
          requestId: reqId,
          payload: {
            requestId: reqId,
            connectorId: item.channel,
            sourceAccountId: prof.profileId,
            channelId: item.channel,
            cursorCheckpoint: item.eventId,
            events: [
              {
                sourceEventId: item.eventId,
                kind: "message.created",
                occurredAt: new Date().toISOString(),
                mode: item.lane,
                conversation: { externalId: `conv-${prof.profileId}`, type: "direct" },
                direction: "inbound",
                sender: { externalId: "+15550000123", isSelf: false, identifiers: [] },
                message: { transport: "whatsapp", contentType: "text", text: item.body },
              },
            ],
          },
        },
        1,
      );
      if (!accepted) {
        totalRelayRetries += 1;
        return false;
      }

      // Write encrypted evidence + FTS5 + 768d Int8 embedding atomically
      const vec = makeUnitVector(DIM, prof.nextSeq * 71 + prof.profileId.length * 13);
      const { quantized, scale } = quantizeFloat32ToInt8Symmetric(vec);
      const nextVecId = prof.simdIndex.count + 1;
      const tx = prof.db.transaction(() => {
        prof.db
          .prepare(
            "INSERT INTO evidence (event_id, channel, profile_tag, body, created_at_ms) VALUES (?, ?, ?, ?, ?)",
          )
          .run(item.eventId, item.channel, prof.profileId, item.body, Date.now());
        prof.db
          .prepare("INSERT INTO evidence_fts (event_id, profile_tag, body) VALUES (?, ?, ?)")
          .run(item.eventId, prof.profileId, item.body);
        prof.db
          .prepare("INSERT INTO vectors (id, scale, vec_i8) VALUES (?, ?, ?)")
          .run(nextVecId, scale, Buffer.from(quantized.buffer, quantized.byteOffset, quantized.byteLength));
      });
      tx();

      if (prof.simdIndex.count < prof.simdIndex.ids.length) {
        const slot = prof.simdIndex.count;
        prof.simdIndex.ids[slot] = nextVecId;
        prof.simdIndex.scales[slot] = scale;
        prof.simdIndex.getInt8View().set(quantized, slot * DIM);
        prof.simdIndex.count += 1;
      }

      prof.relay.forwardResponseFromBrain(
        {
          channel: "mnevie:brain:vault-capture:v1",
          type: "vault_capture_response",
          requestId: reqId,
          response: { ok: true, requestId: reqId, committedEvidenceIds: [item.eventId] },
        },
        1,
      );

      // Write realistic attachment every 8th live message
      if (item.hasAttachment) {
        const attPath = path.join(prof.attachmentsDir, `${item.eventId}.bin`);
        fs.writeFileSync(attPath, crypto.randomBytes(16 * 1024), { mode: 0o600 });
        totalAttachmentsStored += 1;
      }

      prof.committedIds.add(item.eventId);
      prof.committedLiveCount += 1;
      const nowPerf = performance.now();
      processingLatencySamples.push(nowPerf - tProc0);
      captureLagSamples.push(Math.max(0, Date.now() - item.enqueuedWallMs));
      return true;
    };

    // 2. Main sustained multi-profile household load loop
    while (performance.now() < endMs) {
      tick += 1;
      const nowWall = Date.now();

      // Enqueue live WhatsApp + hosted Email batches across all profiles
      for (let i = 0; i < profiles.length; i += 1) {
        const prof = profiles[i];
        const seq = prof.nextSeq++;
        const channel = seq % 3 === 0 ? "hosted_email" : "whatsapp";
        const body = `${prof.profileId} live ${channel} ${keywords[seq % keywords.length]} seq=${seq}`;
        coordinator.enqueueWork(prof.profileId, "live", {
          eventId: `live-${prof.profileId}-${seq}`,
          channel,
          lane: "live",
          body,
          hasAttachment: seq % 8 === 0,
          enqueuedWallMs: nowWall,
        });
      }

      // Competing historical backfill requests from ALL profiles -> coordinator enforces max 1!
      if (tick % 4 === 0) {
        const acquired = [];
        for (const prof of profiles) {
          if (coordinator.tryAcquireBackfillSlot(prof.profileId)) {
            acquired.push(prof);
          }
        }
        const activeCount = coordinator.getActiveBackfillProfiles().length;
        if (activeCount > maxConcurrentBackfillsObserved) {
          maxConcurrentBackfillsObserved = activeCount;
        }
        assert.ok(
          activeCount <= budgets.maxConcurrentBackfillsMax,
          `Backfill concurrency cap violated: ${activeCount} > ${budgets.maxConcurrentBackfillsMax}`,
        );
        for (const prof of acquired) {
          const seq = prof.nextSeq++;
          const ok = commitEvidenceForProfile(prof, {
            eventId: `bf-${prof.profileId}-${seq}`,
            channel: "whatsapp",
            lane: "backfill",
            body: `${prof.profileId} backfill ${keywords[seq % keywords.length]} seq=${seq}`,
            hasAttachment: false,
            enqueuedWallMs: Date.now(),
          });
          if (ok) prof.backfillBatchesDone += 1;
          coordinator.releaseBackfillSlot(prof.profileId);
        }
      }

      // Drain live queue fairly via round-robin across all profiles
      for (let step = 0; step < profiles.length; step += 1) {
        const item = coordinator.dequeueNextWork("live");
        if (!item) break;
        queueAgeSamples.push(Math.max(0, Date.now() - item.enqueuedAtMs));
        const prof = profiles.find((x) => x.profileId === item.profileId);
        if (prof) {
          const committed = commitEvidenceForProfile(prof, item.payload);
          if (!committed) {
            // Re-enqueue on backpressure so zero events are dropped
            coordinator.enqueueWork(prof.profileId, "live", item.payload);
          }
        }
      }

      // Run hybrid search (FTS5 + 768d Int8 Wasm SIMD128) across rotating profiles
      const searchProf = profiles[tick % profiles.length];
      const qVec = queryVectors[tick % queryVectors.length];
      const ftsTerm = ["dentist", "dinner", "flight", "espresso", "clinic", "soccer"][tick % 6];
      const tSearch0 = performance.now();
      const vecHits = searchProf.simdIndex.scanTopKInt8(qVec, 10);
      const ftsRows = searchProf.db
        .prepare(
          "SELECT event_id, profile_tag FROM evidence_fts WHERE evidence_fts MATCH ? ORDER BY bm25(evidence_fts) LIMIT 10",
        )
        .all(ftsTerm);
      searchLatencySamples.push(performance.now() - tSearch0);
      searchProf.searchCount += 1;
      assert.ok(vecHits.length > 0);
      for (const r of ftsRows) {
        if (r.profile_tag !== searchProf.profileId) {
          crossProfileDisclosures += 1;
        }
      }

      // Simulate brief inference throttle pressure once mid-run & recover
      const elapsedSec = (performance.now() - startMs) / 1_000;
      if (tick % 25 === 0) {
        monitor.applySampleOverride({
          onBattery: false,
          cpuLoadRatio: 0.78,
          memoryPressure: "moderate",
          freeDiskBytes: 40 * 1024 * 1024 * 1024,
        });
        const dec = coordinator.getResourceDecision();
        if (!dec.allowBackfillLane) {
          inferenceThrottlePauses += 1;
        }
        monitor.applySampleOverride({
          onBattery: false,
          cpuLoadRatio: 0.25,
          memoryPressure: "nominal",
          freeDiskBytes: 40 * 1024 * 1024 * 1024,
        });
      }

      // Scheduled encrypted backup snapshot across all profiles at ~40% elapsed
      if (!backedUpOnce && elapsedSec >= cfg.durationSeconds * 0.4) {
        backedUpOnce = true;
        for (const prof of profiles) {
          const snapPath = path.join(prof.backupsDir, `snapshot-${Date.now()}.sqlite`);
          prof.db.pragma("wal_checkpoint(PASSIVE)");
          prof.db.exec(`VACUUM INTO '${snapPath.replace(/'/g, "''")}'`);
          assert.ok(fs.existsSync(snapPath) && fs.statSync(snapPath).size > 0);
          totalScheduledBackups += 1;
        }
      }

      // Simultaneous profile restarts (close + reopen ChaCha20 vaults + integrity check) at ~70% elapsed
      if (!restartedOnce && elapsedSec >= cfg.durationSeconds * 0.7) {
        restartedOnce = true;
        for (const prof of profiles) {
          prof.db.pragma("wal_checkpoint(TRUNCATE)");
          prof.db.close();
          prof.db = openEncryptedVault(prof.dbPath, prof.dekHex);
          totalProfileRestarts += 1;
        }
      }

      sampleRss();
      // Yield event loop briefly to keep realistic pacing and avoid busy-spin
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // 3. Final drain & zero-lost-evidence audit across every profile
    let remaining;
    while ((remaining = coordinator.dequeueNextWork("live")) !== null) {
      const prof = profiles.find((x) => x.profileId === remaining.profileId);
      if (prof) {
        const committed = commitEvidenceForProfile(prof, remaining.payload);
        if (!committed) droppedEvents += 1;
      }
    }

    let lostCommittedEvidence = 0;
    let starvedProfiles = 0;
    let totalDiskGrowthBytes = 0;
    let totalNewCommittedMsgs = 0;

    for (const prof of profiles) {
      prof.db.pragma("wal_checkpoint(TRUNCATE)");
      const dbBytesAfter = getDbTotalBytes(prof.dbPath);
      const growthBytes = Math.max(0, dbBytesAfter - prof.baselineDbBytes);
      totalDiskGrowthBytes += growthBytes;
      totalNewCommittedMsgs += prof.committedIds.size;

      if (prof.committedLiveCount === 0 || prof.searchCount === 0) {
        starvedProfiles += 1;
      }

      const rows = prof.db
        .prepare("SELECT event_id FROM evidence WHERE event_id NOT LIKE 'seed-%'")
        .all();
      const persistedSet = new Set(rows.map((r) => r.event_id));
      for (const expectedId of prof.committedIds) {
        if (!persistedSet.has(expectedId)) {
          lostCommittedEvidence += 1;
        }
      }
      prof.db.close();
    }

    sampleRss();

    const avgBytesPerMsg = totalNewCommittedMsgs > 0 ? totalDiskGrowthBytes / totalNewCommittedMsgs : 0;
    const diskGrowthPer10kMsgsMiB = Number(((avgBytesPerMsg * 10_000) / (1024 * 1024)).toFixed(2));
    const captureLagP95Ms = Number(percentile(captureLagSamples, 95).toFixed(2));
    const hybridSearchP95Ms = Number(percentile(searchLatencySamples, 95).toFixed(2));
    const processingLatencyP95Ms = Number(percentile(processingLatencySamples, 95).toFixed(2));
    const liveQueueAgeP95Ms = Number(percentile(queueAgeSamples, 95).toFixed(2));
    const peakRssMiB = Number((peakRssBytes / (1024 * 1024)).toFixed(2));
    const retryRatePercent =
      totalRelayAttempts > 0
        ? Number(((totalRelayRetries / totalRelayAttempts) * 100).toFixed(3))
        : 0;

    const checks = {
      captureLag: captureLagP95Ms <= budgets.captureLagP95MsMax,
      hybridSearch: hybridSearchP95Ms <= budgets.hybridSearchP95MsMax,
      processingLatency: processingLatencyP95Ms <= budgets.processingLatencyP95MsMax,
      liveQueueAge: liveQueueAgeP95Ms <= budgets.liveQueueAgeP95MsMax,
      peakRss: peakRssMiB <= budgets.peakRssMiBMax,
      diskGrowth: diskGrowthPer10kMsgsMiB <= budgets.diskGrowthPer10kMsgsMiBMax,
      relayReliability:
        retryRatePercent < budgets.retryRatePercentMax && droppedEvents <= budgets.droppedEventsMax,
      backfillCap: maxConcurrentBackfillsObserved <= budgets.maxConcurrentBackfillsMax,
      zeroLostEvidence: lostCommittedEvidence === 0,
      zeroCrossProfileDisclosures: crossProfileDisclosures === 0,
      zeroStarvedProfiles: starvedProfiles === 0,
    };
    const passed = Object.values(checks).every(Boolean);

    const report = {
      generatedAt: new Date().toISOString(),
      passed,
      config: {
        profiles: cfg.profiles,
        durationSeconds: cfg.durationSeconds,
        vectorsPerProfile: cfg.vectorsPerProfile,
        embeddingDim: DIM,
      },
      host: {
        platform: getPlatformKind(),
        arch: process.arch,
        nodeVersion: process.version,
        cpuCores: cpus().length,
        totalRamGiB: Number((totalmem() / (1024 * 1024 * 1024)).toFixed(2)),
      },
      budgets,
      metrics: {
        captureLagP95Ms,
        hybridSearchP95Ms,
        processingLatencyP95Ms,
        liveQueueAgeP95Ms,
        peakRssMiB,
        diskGrowthPer10kMsgsMiB,
        totalCommittedEvidence: totalNewCommittedMsgs,
        totalSearchesExecuted: searchLatencySamples.length,
        totalRelayAttempts,
        totalRelayRetries,
        retryRatePercent,
        droppedEvents,
        maxConcurrentBackfillsObserved,
        totalScheduledBackups,
        totalProfileRestarts,
        totalAttachmentsStored,
        inferenceThrottlePauses,
        lostCommittedEvidence,
        crossProfileDisclosures,
        starvedProfiles,
      },
      checks,
    };

    const md = buildMarkdownReport(report);
    if (cfg.jsonOut) {
      fs.mkdirSync(path.dirname(cfg.jsonOut), { recursive: true });
      fs.writeFileSync(cfg.jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    if (cfg.mdOut) {
      fs.mkdirSync(path.dirname(cfg.mdOut), { recursive: true });
      fs.writeFileSync(cfg.mdOut, `${md}\n`, "utf8");
    }

    console.log(JSON.stringify(report, null, 2));
    if (!passed) {
      console.error("A12 household qualification failed one or more Phase 0 budgets.");
      process.exitCode = 1;
    }
  } finally {
    for (const prof of profiles) {
      try {
        if (prof.db?.open) prof.db.close();
      } catch {
        // Ignore already-closed DB.
      }
    }
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

await runQualification();
