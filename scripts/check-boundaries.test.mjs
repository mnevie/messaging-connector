import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkBoundaries } from "./check-boundaries.mjs";

function withTempWorkspace(setupFn) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-mc-boundary-"));
  try {
    setupFn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("checkBoundaries passes on clean plugin workspace structure", () => {
  withTempWorkspace((dir) => {
    fs.mkdirSync(path.join(dir, "packages/incoming-apple-messages/src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "packages/incoming-whatsapp/src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "packages/outgoing-mnevie/src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "apps/desktop/src/runtime"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "packages/incoming-apple-messages/src/index.ts"),
      'import "@mnevie/connector-core";\nexport const x = 1;\n',
    );
    fs.writeFileSync(
      path.join(dir, "packages/incoming-whatsapp/src/index.ts"),
      'import "@mnevie/connector-core";\nexport const y = 2;\n',
    );
    fs.writeFileSync(
      path.join(dir, "packages/outgoing-mnevie/src/index.ts"),
      'import "@mnevie/connector-core";\nimport "@mnevie/ingestion-client";\nexport const z = 3;\n',
    );
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/main.ts"),
      'import "@mnevie/incoming-whatsapp";\nconsole.log("smoke");\n',
    );
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/runtime/host.ts"),
      'import "@mnevie/connector-core";\nexport async function load(pkg: string) { return await import(pkg); }\n',
    );
    fs.writeFileSync(
      path.join(dir, "README.md"),
      `# Docs\nApple Messages reads ${["chat", "db"].join(".")} on macOS.\n`,
    );
    const res = checkBoundaries(dir);
    assert.equal(res.sourceFilesChecked, 5);
  });
});

test("checkBoundaries enforces strict directional isolation in packages/incoming-*", () => {
  withTempWorkspace((dir) => {
    fs.mkdirSync(path.join(dir, "packages/incoming-apple-messages/src"), { recursive: true });
    const baileysPkg = ["@whiskeysockets", "baileys"].join("/");
    fs.writeFileSync(
      path.join(dir, "packages/incoming-apple-messages/src/bad-baileys.ts"),
      `import makeWASocket from "${baileysPkg}";\n`,
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden WhatsApp\/Baileys dependency/);
    fs.rmSync(path.join(dir, "packages/incoming-apple-messages/src/bad-baileys.ts"));

    fs.writeFileSync(
      path.join(dir, "packages/incoming-apple-messages/src/bad-client.ts"),
      'import "@mnevie/ingestion-client";\n',
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden outgoing\/client\/cross-incoming dependency/);
    fs.rmSync(path.join(dir, "packages/incoming-apple-messages/src/bad-client.ts"));

    fs.writeFileSync(
      path.join(dir, "packages/incoming-apple-messages/src/bad-outgoing.ts"),
      'import "@mnevie/outgoing-mnevie";\n',
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden outgoing\/client\/cross-incoming dependency/);
    fs.rmSync(path.join(dir, "packages/incoming-apple-messages/src/bad-outgoing.ts"));

    fs.writeFileSync(
      path.join(dir, "packages/incoming-apple-messages/src/bad-peer.ts"),
      'import "@mnevie/incoming-whatsapp";\n',
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden outgoing\/client\/cross-incoming dependency/);
  });
});

test("checkBoundaries rejects Apple Messages internals in packages/incoming-whatsapp and apps/desktop/src", () => {
  withTempWorkspace((dir) => {
    fs.mkdirSync(path.join(dir, "packages/incoming-whatsapp/src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "packages/incoming-whatsapp/src/bad.ts"),
      `export const db = "${["chat", "db"].join(".")}";\n`,
    );
    assert.throws(() => checkBoundaries(dir), /Apple Messages chat\.db reference/);
    fs.rmSync(path.join(dir, "packages/incoming-whatsapp/src/bad.ts"));

    fs.mkdirSync(path.join(dir, "apps/desktop/src/ui"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/ui/bad.ts"),
      `export const helper = "${["Contacts", "Helper"].join("")}";\n`,
    );
    assert.throws(() => checkBoundaries(dir), /ContactsHelper reference/);
  });
});

test("checkBoundaries rejects static plugin imports in apps/desktop/src/runtime and src/ui", () => {
  withTempWorkspace((dir) => {
    fs.mkdirSync(path.join(dir, "apps/desktop/src/runtime"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/runtime/bad.ts"),
      'import plugin from "@mnevie/incoming-whatsapp";\nexport default plugin;\n',
    );
    assert.throws(() => checkBoundaries(dir), /Static plugin import forbidden/);
    fs.rmSync(path.join(dir, "apps/desktop/src/runtime/bad.ts"));

    fs.mkdirSync(path.join(dir, "apps/desktop/src/ui"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/ui/bad.ts"),
      'import out from "@mnevie/outgoing-mnevie";\nexport default out;\n',
    );
    assert.throws(() => checkBoundaries(dir), /Static plugin import forbidden/);
  });
});

test("checkBoundaries rejects deep relative cross-package imports", () => {
  withTempWorkspace((dir) => {
    fs.mkdirSync(path.join(dir, "apps/desktop/src"), { recursive: true });
    const deep = ["..", "..", "packages", "incoming-apple-messages", "src", "index.js"].join("/");
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/bad.ts"),
      `import { x } from "${deep}";\n`,
    );
    assert.throws(() => checkBoundaries(dir), /Deep cross-package relative import forbidden/);
  });
});

test("checkBoundaries allows @mnevie/messaging-connector and rejects legacy @mnevie/desktop-connector or channel-*", () => {
  withTempWorkspace((dir) => {
    fs.mkdirSync(path.join(dir, "apps/desktop/src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/ok.ts"),
      'import "@mnevie/messaging-connector";\n',
    );
    assert.equal(checkBoundaries(dir).sourceFilesChecked, 1);

    const legacyPkg = ["@mnevie", "desktop-connector"].join("/");
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/bad.ts"),
      `import "${legacyPkg}";\n`,
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden private @mnevie package/);
    fs.rmSync(path.join(dir, "apps/desktop/src/bad.ts"));

    const legacyChannel = ["@mnevie", "channel-whatsapp"].join("/");
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/bad2.ts"),
      `import "${legacyChannel}";\n`,
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden private @mnevie package/);
  });
});

test("checkBoundaries allows @mnevie/connector-core and rejects forbidden imports inside packages/connector-core", () => {
  withTempWorkspace((dir) => {
    fs.mkdirSync(path.join(dir, "packages/connector-core/src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "apps/desktop/src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "packages/connector-core/src/index.ts"),
      'import "@mnevie/connector-kit/platform";\nimport "@mnevie/ingestion-protocol";\n',
    );
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/host.ts"),
      'import "@mnevie/connector-core";\n',
    );
    assert.equal(checkBoundaries(dir).sourceFilesChecked, 2);

    fs.writeFileSync(
      path.join(dir, "packages/connector-core/src/bad-client.ts"),
      'import "@mnevie/ingestion-client";\n',
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden plugin\/client dependency/);
    fs.rmSync(path.join(dir, "packages/connector-core/src/bad-client.ts"));

    fs.writeFileSync(
      path.join(dir, "packages/connector-core/src/bad-incoming.ts"),
      'import "@mnevie/incoming-whatsapp";\n',
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden plugin\/client dependency/);
    fs.rmSync(path.join(dir, "packages/connector-core/src/bad-incoming.ts"));

    fs.writeFileSync(
      path.join(dir, "packages/connector-core/src/bad-relative.ts"),
      'import "../../incoming-whatsapp/src/index.js";\n',
    );
    assert.throws(() => checkBoundaries(dir), /Deep cross-package relative import forbidden/);
  });
});

test("checkBoundaries allows @mnevie/outgoing-mnevie and enforces isolation in packages/outgoing-*", () => {
  withTempWorkspace((dir) => {
    fs.mkdirSync(path.join(dir, "packages/outgoing-mnevie/src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "packages/outgoing-mnevie/package.json"),
      JSON.stringify({
        name: "@mnevie/outgoing-mnevie",
        dependencies: {
          "@mnevie/connector-core": "workspace:*",
          "@mnevie/connector-kit": "0.1.0",
          "@mnevie/ingestion-client": "0.2.0",
          "@mnevie/ingestion-protocol": "0.2.0",
        },
      }),
    );
    fs.writeFileSync(
      path.join(dir, "packages/outgoing-mnevie/src/index.ts"),
      'import "@mnevie/connector-core";\nimport "@mnevie/ingestion-client";\n',
    );
    assert.equal(checkBoundaries(dir).sourceFilesChecked, 1);

    const incomingPkg = ["@mnevie", "incoming-whatsapp"].join("/");
    fs.writeFileSync(
      path.join(dir, "packages/outgoing-mnevie/src/bad-incoming.ts"),
      `import "${incomingPkg}";\n`,
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden incoming\/cross-outgoing dependency/);
    fs.rmSync(path.join(dir, "packages/outgoing-mnevie/src/bad-incoming.ts"));

    const otherOutgoingPkg = ["@mnevie", "outgoing-muse"].join("/");
    fs.writeFileSync(
      path.join(dir, "packages/outgoing-mnevie/src/bad-outgoing.ts"),
      `import "${otherOutgoingPkg}";\n`,
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden incoming\/cross-outgoing dependency/);
    fs.rmSync(path.join(dir, "packages/outgoing-mnevie/src/bad-outgoing.ts"));

    fs.writeFileSync(
      path.join(dir, "packages/outgoing-mnevie/src/bad-jid.ts"),
      `export const jid = "15551234567@${["s.whatsapp", "net"].join(".")}";\n`,
    );
    assert.throws(() => checkBoundaries(dir), /legacy WhatsApp JID literal/);
    fs.rmSync(path.join(dir, "packages/outgoing-mnevie/src/bad-jid.ts"));

    fs.writeFileSync(
      path.join(dir, "packages/outgoing-mnevie/src/bad-apple.ts"),
      `export const db = "${["chat", "db"].join(".")}";\n`,
    );
    assert.throws(() => checkBoundaries(dir), /Apple Messages chat\.db reference/);
  });
});

test("checkBoundaries allows @mnevie/incoming-google-messages and enforces isolation", () => {
  withTempWorkspace((dir) => {
    fs.mkdirSync(path.join(dir, "packages/incoming-google-messages/src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "packages/incoming-google-messages/package.json"),
      JSON.stringify({
        name: "@mnevie/incoming-google-messages",
        dependencies: {
          "@mnevie/connector-core": "workspace:*",
          "@mnevie/connector-kit": "0.1.0",
          "@mnevie/ingestion-protocol": "0.2.0",
          protobufjs: "^7.4.0",
          qrcode: "^1.5.4",
        },
      }),
    );
    fs.writeFileSync(
      path.join(dir, "packages/incoming-google-messages/src/index.ts"),
      'import "@mnevie/connector-core";\nimport "@mnevie/ingestion-protocol";\nexport const gm = 1;\n',
    );
    assert.equal(checkBoundaries(dir).sourceFilesChecked, 1);

    fs.writeFileSync(
      path.join(dir, "packages/incoming-google-messages/src/bad-wa.ts"),
      'import "@mnevie/incoming-whatsapp";\n',
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden outgoing\/client\/cross-incoming dependency/);
    fs.rmSync(path.join(dir, "packages/incoming-google-messages/src/bad-wa.ts"));

    fs.writeFileSync(
      path.join(dir, "packages/incoming-google-messages/src/bad-client.ts"),
      'import "@mnevie/ingestion-client";\n',
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden outgoing\/client\/cross-incoming dependency/);
    fs.rmSync(path.join(dir, "packages/incoming-google-messages/src/bad-client.ts"));

    const baileysPkg = ["@whiskeysockets", "baileys"].join("/");
    fs.writeFileSync(
      path.join(dir, "packages/incoming-google-messages/src/bad-baileys.ts"),
      `import "${baileysPkg}";\n`,
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden WhatsApp\/Baileys dependency/);
    fs.rmSync(path.join(dir, "packages/incoming-google-messages/src/bad-baileys.ts"));

    fs.writeFileSync(
      path.join(dir, "packages/incoming-google-messages/src/bad-jid.ts"),
      `export const jid = "15551234567@${["s.whatsapp", "net"].join(".")}";\n`,
    );
    assert.throws(() => checkBoundaries(dir), /legacy WhatsApp JID literal/);
    fs.rmSync(path.join(dir, "packages/incoming-google-messages/src/bad-jid.ts"));

    fs.writeFileSync(
      path.join(dir, "packages/incoming-google-messages/src/bad-apple.ts"),
      `export const db = "${["chat", "db"].join(".")}";\n`,
    );
    assert.throws(() => checkBoundaries(dir), /Apple Messages chat\.db reference/);
  });
});

test("checkBoundaries allows @mnevie/brain-ports, @mnevie/brain-agent-core, @mnevie/brain-actions, and @mnevie/outgoing-local-brain while forbidding Vault SQLite in incoming/outgoing/connector-worker", () => {
  withTempWorkspace((dir) => {
    fs.mkdirSync(path.join(dir, "packages/outgoing-local-brain/src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "packages/incoming-whatsapp/src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "apps/desktop/src/runtime"), { recursive: true });

    fs.writeFileSync(
      path.join(dir, "packages/outgoing-local-brain/package.json"),
      JSON.stringify({
        name: "@mnevie/outgoing-local-brain",
        dependencies: {
          "@mnevie/brain-ports": "0.1.0",
          "@mnevie/connector-core": "workspace:*",
          "@mnevie/connector-kit": "0.1.0",
          "@mnevie/ingestion-protocol": "0.2.0",
        },
      }),
    );
    fs.writeFileSync(
      path.join(dir, "packages/outgoing-local-brain/src/index.ts"),
      'import "@mnevie/brain-ports/ipc";\nimport "@mnevie/connector-core";\nexport const ok = true;\n',
    );
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/runtime/brain-worker.ts"),
      'import "@mnevie/brain-ports/stubs";\nimport "@mnevie/brain-agent-core";\nimport "@mnevie/brain-actions";\nexport const bw = true;\n',
    );
    assert.equal(checkBoundaries(dir).sourceFilesChecked, 2);

    fs.writeFileSync(
      path.join(dir, "packages/outgoing-local-brain/src/bad-sqlite.ts"),
      'import Database from "better-sqlite3-multiple-ciphers";\nexport { Database };\n',
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden direct Vault SQLite import/);
    fs.rmSync(path.join(dir, "packages/outgoing-local-brain/src/bad-sqlite.ts"));

    fs.writeFileSync(
      path.join(dir, "packages/outgoing-local-brain/src/bad-vault-file.ts"),
      `export const dbPath = "${["vault", "sqlite"].join(".")}";\n`,
    );
    assert.throws(() => checkBoundaries(dir), /direct Vault SQLite database filename reference/);
    fs.rmSync(path.join(dir, "packages/outgoing-local-brain/src/bad-vault-file.ts"));

    const brainStoragePkg = ["@mnevie", "brain-storage-sqlite"].join("/");
    fs.writeFileSync(
      path.join(dir, "packages/incoming-whatsapp/src/bad-vault.ts"),
      `import "${brainStoragePkg}";\n`,
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden direct Vault SQLite import/);
    fs.rmSync(path.join(dir, "packages/incoming-whatsapp/src/bad-vault.ts"));

    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/runtime/connector-worker.ts"),
      'import "better-sqlite3-multiple-ciphers";\n',
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden direct Vault SQLite import/);
    fs.rmSync(path.join(dir, "apps/desktop/src/runtime/connector-worker.ts"));

    fs.writeFileSync(
      path.join(dir, "packages/outgoing-local-brain/src/bad-node-sqlite.ts"),
      'import { DatabaseSync } from "node:sqlite";\nexport { DatabaseSync };\n',
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden direct Vault SQLite import/);
    fs.rmSync(path.join(dir, "packages/outgoing-local-brain/src/bad-node-sqlite.ts"));

    fs.writeFileSync(
      path.join(dir, "packages/incoming-whatsapp/src/bad-sqlite3.ts"),
      'import sqlite3 from "sqlite3";\nexport { sqlite3 };\n',
    );
    assert.throws(() => checkBoundaries(dir), /Forbidden direct Vault SQLite import/);
  });
});

test("checkBoundaries allows @mnevie/brain-storage-sqlite ONLY in brain-worker* and vault-backup-manager*", () => {
  withTempWorkspace((dir) => {
    const brainStoragePkg = ["@mnevie", "brain-storage-sqlite"].join("/");
    fs.mkdirSync(path.join(dir, "apps/desktop/src/runtime"), { recursive: true });
    fs.mkdirSync(path.join(dir, "apps/desktop/src/ui"), { recursive: true });
    fs.mkdirSync(path.join(dir, "packages/connector-core/src"), { recursive: true });

    fs.writeFileSync(
      path.join(dir, "apps/desktop/package.json"),
      JSON.stringify({
        name: "@mnevie/messaging-connector",
        dependencies: { [brainStoragePkg]: "0.1.0" },
      }),
    );
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/runtime/brain-worker.ts"),
      `export async function open() { return await import("${brainStoragePkg}"); }\n`,
    );
    fs.mkdirSync(path.join(dir, "apps/desktop/src/runtime/__tests__"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/runtime/vault-backup-manager.ts"),
      `export async function backup() { return await import("${brainStoragePkg}"); }\n`,
    );
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/runtime/__tests__/vault-backup-manager-cross-platform.test.ts"),
      `import { SqliteBrainStorage } from "${brainStoragePkg}";\nexport { SqliteBrainStorage };\n`,
    );
    assert.equal(checkBoundaries(dir).sourceFilesChecked, 3);

    const forbiddenTargets = [
      "apps/desktop/src/main.ts",
      "apps/desktop/src/runtime/desktop-host-service.ts",
      "apps/desktop/src/runtime/brain-worker-host.ts",
      "apps/desktop/src/runtime/connector-worker.ts",
      "apps/desktop/src/runtime/__tests__/other-forbidden.test.ts",
      "apps/desktop/src/ui/renderer.ts",
      "packages/connector-core/src/bad.ts",
    ];

    for (const relTarget of forbiddenTargets) {
      const absTarget = path.join(dir, relTarget);
      fs.writeFileSync(absTarget, `import "${brainStoragePkg}";\n`);
      assert.throws(() => checkBoundaries(dir), /Forbidden direct Vault SQLite import/);
      fs.rmSync(absTarget);
    }
  });
});

test("checkBoundaries forbids Electron imports in apps/desktop/src/daemon and apps/desktop/src/updater", () => {
  withTempWorkspace((dir) => {
    fs.mkdirSync(path.join(dir, "apps/desktop/src/daemon"), { recursive: true });
    fs.mkdirSync(path.join(dir, "apps/desktop/src/updater"), { recursive: true });

    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/daemon/ok.ts"),
      'import fs from "node:fs";\nexport const x = fs;\n',
    );
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/updater/ok.ts"),
      'import crypto from "node:crypto";\nexport const y = crypto;\n',
    );
    assert.equal(checkBoundaries(dir).sourceFilesChecked, 2);

    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/daemon/bad-electron.ts"),
      'import { app } from "electron";\nexport const a = app;\n',
    );
    assert.throws(
      () => checkBoundaries(dir),
      /Forbidden Electron dependency in pure-Node daemon\/updater module/,
    );
    fs.rmSync(path.join(dir, "apps/desktop/src/daemon/bad-electron.ts"));

    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/updater/bad-updater.ts"),
      'import { autoUpdater } from "electron-updater";\nexport const u = autoUpdater;\n',
    );
    assert.throws(
      () => checkBoundaries(dir),
      /Forbidden Electron dependency in pure-Node daemon\/updater module/,
    );
  });
});
