import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { app, BrowserWindow, ipcMain } from "electron";
import { INGESTION_SCHEMA_VERSION } from "@mnevie/ingestion-protocol";
import { createContentFreeCrashReporter } from "@mnevie/connector-kit/diagnostics";
import {
  ElectronSafeStorageSecretStore,
  SecretStoreUnavailableError,
  createDirectoryAppPaths,
  createInMemorySecretStore,
  getPlatformKind,
} from "@mnevie/connector-kit/platform";
import { EncryptedConnectorStore, EncryptedDatabaseError } from "@mnevie/connector-kit/storage";
import { resolveContactsHelperPath } from "./contacts/contacts-adapter.js";
import { APP_NAME } from "./index.js";
import { ChatDbReader, checkFullDiskAccess } from "./reader/chat-db-reader.js";
import {
  TEXTING_CONNECTOR_APP_ID,
  TEXTING_CONNECTOR_VERSION,
  createTextingAutoUpdaterAdapter,
  loadElectronAutoUpdater,
  startTextingConnectorService,
  type TextingConnectorServiceHandle,
} from "./runtime/texting-connector-service.js";
import { TextingSpoolStore } from "./store/texting-spool-store.js";
import {
  CONTROL_WINDOW_WEB_PREFERENCES,
  createControlWindowController,
  resolveControlWindowAssetPaths,
} from "./ui/control-window.js";

function createMinimalSyntheticSmokeChatDb(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.pragma("journal_mode = WAL");
    db.exec(`
      CREATE TABLE _SqliteDatabaseProperties (
        key TEXT PRIMARY KEY,
        value TEXT
      );
      INSERT INTO _SqliteDatabaseProperties (key, value) VALUES
        ('_ClientVersion', '18001'),
        ('DBVersion', '16000');

      CREATE TABLE handle (
        ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        country TEXT,
        service TEXT NOT NULL,
        uncanonicalized_id TEXT
      );

      CREATE TABLE chat (
        ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
        guid TEXT UNIQUE NOT NULL,
        style INTEGER NOT NULL,
        chat_identifier TEXT NOT NULL,
        service_name TEXT NOT NULL,
        display_name TEXT,
        group_id TEXT,
        last_addressed_handle TEXT,
        account_login TEXT
      );

      CREATE TABLE message (
        ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
        guid TEXT UNIQUE NOT NULL,
        text TEXT,
        attributedBody BLOB,
        handle_id INTEGER DEFAULT 0,
        service TEXT,
        date INTEGER DEFAULT 0,
        date_read INTEGER DEFAULT 0,
        date_delivered INTEGER DEFAULT 0,
        date_edited INTEGER DEFAULT 0,
        date_retracted INTEGER DEFAULT 0,
        is_from_me INTEGER DEFAULT 0,
        cache_has_attachments INTEGER DEFAULT 0,
        item_type INTEGER DEFAULT 0,
        group_action_type INTEGER DEFAULT 0,
        associated_message_guid TEXT,
        associated_message_type INTEGER DEFAULT 0,
        associated_message_emoji TEXT,
        reply_to_guid TEXT,
        thread_originator_guid TEXT,
        destination_caller_id TEXT,
        account TEXT
      );

      CREATE TABLE attachment (
        ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
        guid TEXT UNIQUE NOT NULL,
        filename TEXT,
        mime_type TEXT,
        uti TEXT,
        transfer_name TEXT,
        total_bytes INTEGER DEFAULT 0,
        is_sticker INTEGER DEFAULT 0
      );

      CREATE TABLE chat_handle_join (
        chat_id INTEGER NOT NULL,
        handle_id INTEGER NOT NULL
      );

      CREATE TABLE chat_message_join (
        chat_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL,
        message_date INTEGER DEFAULT 0
      );

      CREATE TABLE message_attachment_join (
        message_id INTEGER NOT NULL,
        attachment_id INTEGER NOT NULL
      );
    `);
  } finally {
    db.close();
  }
}

async function runTextingElectronSmoke(): Promise<{
  ok: true;
  app: typeof APP_NAME;
  platform: string;
  electron: string | undefined;
  protocolVersion: typeof INGESTION_SCHEMA_VERSION;
  safeStorageAvailable: boolean;
  storeOk: boolean;
  chatDbProbeOk: boolean;
  contactsHelperPathOk: boolean;
  uiSandboxOk: boolean;
  updaterOk: boolean;
}> {
  const tempDir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-txt-smoke-"));
  try {
    const paths = createDirectoryAppPaths(tempDir);
    const osSecretStore = new ElectronSafeStorageSecretStore({
      secretsDir: paths.secretsDir,
    });

    let safeStorageAvailable = false;
    try {
      await osSecretStore.setSecret("txt_smoke_key", "txt_smoke_val");
      assert.equal(await osSecretStore.getSecret("txt_smoke_key"), "txt_smoke_val");
      await osSecretStore.clearAll();
      safeStorageAvailable = true;
    } catch (err) {
      if (!(err instanceof SecretStoreUnavailableError)) {
        throw err;
      }
      safeStorageAvailable = false;
    }

    const secretStore = safeStorageAvailable ? osSecretStore : createInMemorySecretStore();
    const store = await EncryptedConnectorStore.open({
      dbPath: paths.dbPath,
      secretStore,
    });
    const spoolStore = await TextingSpoolStore.open({
      store,
      secretStore,
    });
    assert.equal(spoolStore.isClosed(), false);
    spoolStore.close();
    store.close();

    // Verify fail-closed wrong DEK rejection on SQLCipher DB.
    let wrongKeyRejected = false;
    const wrongSecretStore = createInMemorySecretStore({
      sqlite_dek_v1: "aa".repeat(32),
    });
    try {
      await EncryptedConnectorStore.open({
        dbPath: paths.dbPath,
        secretStore: wrongSecretStore,
      });
    } catch (err) {
      if (err instanceof EncryptedDatabaseError && err.sqliteCode === "SQLITE_NOTADB") {
        wrongKeyRejected = true;
      } else {
        throw err;
      }
    }
    assert.equal(wrongKeyRejected, true);

    const reopened = await EncryptedConnectorStore.open({
      dbPath: paths.dbPath,
      secretStore,
    });
    await reopened.wipeLocalState();
    assert.equal(fs.existsSync(paths.dbPath), false);

    // Verify synthetic chat.db probe & schema guard (never touches real ~/Library/Messages/chat.db).
    const syntheticChatDbPath = path.join(tempDir, "synthetic-chat.db");
    createMinimalSyntheticSmokeChatDb(syntheticChatDbPath);
    const fdaProbe = checkFullDiskAccess(syntheticChatDbPath);
    assert.equal(fdaProbe.ok, true);
    assert.equal(fdaProbe.status, "granted");
    const chatReader = ChatDbReader.open({
      dbPath: syntheticChatDbPath,
      schemaOptions: { requirePropertiesTable: true },
    });
    assert.equal(chatReader.schemaFamily, "sequoia_15_plus");
    chatReader.close();

    // Verify Swift Contacts helper path resolution on macOS (without invoking TCC).
    const platformKind = getPlatformKind();
    let contactsHelperPathOk = true;
    if (platformKind === "macos") {
      const helperPath = resolveContactsHelperPath();
      contactsHelperPathOk = Boolean(helperPath && fs.existsSync(helperPath));
      assert.equal(
        contactsHelperPathOk,
        true,
        `Expected compiled mnevie-contacts-helper binary, resolved=${String(helperPath)}`,
      );
    }

    // Verify sandboxed UI HTML + CSP + CJS preload bridge in hidden BrowserWindow.
    const { appHtmlPath, preloadPath } = resolveControlWindowAssetPaths();
    assert.equal(fs.existsSync(appHtmlPath), true, `Missing UI HTML: ${appHtmlPath}`);
    assert.equal(fs.existsSync(preloadPath), true, `Missing CJS preload: ${preloadPath}`);
    const htmlContent = fs.readFileSync(appHtmlPath, "utf8");
    assert.match(
      htmlContent,
      /default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none';/,
    );
    const preloadContent = fs.readFileSync(preloadPath, "utf8");
    assert.equal(/\bexport\s+/.test(preloadContent), false);

    ipcMain.removeHandler("txt:get-state");
    ipcMain.handle("txt:get-state", async () => ({
      clientVersion: TEXTING_CONNECTOR_VERSION,
      shellStatus: "disconnected",
      statusDetail: null,
      accountLabel: null,
      authState: "signed_out",
      installationId: null,
      deviceKey: "00000000-0000-4000-8000-000000000000",
      generation: 1,
      queuedEvents: 0,
      queueAgeSec: 0,
      fdaStatus: "full_disk_access_denied",
      fdaSettingsUrl:
        "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
      schemaSupported: true,
      schemaFamily: null,
      schemaErrorReason: null,
      contactsStatus: "not_determined",
      contactsSkipped: false,
      contactsCount: 0,
      contactsSettingsUrl:
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Contacts",
      syncSettings: { mode: "live", backfillDays: 7, localCapturePaused: false },
      localFilterMode: "opt_out",
      serverFilterMode: null,
      lastSeenAtIso: null,
      offlineSinceIso: null,
      offlineDurationSec: 0,
      offlineNudgeActive: false,
      wiped: false,
      takeoverDisplaced: false,
      updateRequiredMinVersion: null,
      updaterStatus: { state: "idle" },
      lastPolicySyncAtIso: null,
      chats: [],
      lastError: null,
      webChannelSettingsUrl: "https://mnevie.com/settings/whatsapp-channels",
    }));

    const smokeWin = new BrowserWindow({
      show: false,
      webPreferences: {
        ...CONTROL_WINDOW_WEB_PREFERENCES,
        preload: preloadPath,
      },
    });
    try {
      await smokeWin.loadFile(appHtmlPath);
      const bridgeCheck = (await smokeWin.webContents.executeJavaScript(
        `(() => ({
          hasBridge: typeof window.mnevieTexting === "object" && typeof window.mnevieTexting.probeFullDiskAccess === "function",
          noProcess: typeof process === "undefined",
          noRequire: typeof require === "undefined",
          noIpcRenderer: typeof window.ipcRenderer === "undefined"
        }))()`,
      )) as {
        hasBridge: boolean;
        noProcess: boolean;
        noRequire: boolean;
        noIpcRenderer: boolean;
      };
      assert.equal(bridgeCheck.hasBridge, true);
      assert.equal(bridgeCheck.noProcess, true);
      assert.equal(bridgeCheck.noRequire, true);
      assert.equal(bridgeCheck.noIpcRenderer, true);
    } finally {
      ipcMain.removeHandler("txt:get-state");
      if (!smokeWin.isDestroyed()) {
        smokeWin.destroy();
      }
    }

    // Verify ElectronAutoUpdaterAdapter resolves electron-updater singleton in ESM.
    const resolvedUpdater = await loadElectronAutoUpdater();
    assert.equal(typeof resolvedUpdater, "object");
    assert.notEqual(resolvedUpdater, null);
    assert.equal(typeof resolvedUpdater.checkForUpdates, "function");
    assert.equal(typeof resolvedUpdater.downloadUpdate, "function");
    assert.equal(typeof resolvedUpdater.quitAndInstall, "function");

    const rejectServer = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      rejectServer.once("error", reject);
      rejectServer.listen(0, "127.0.0.1", () => resolve());
    });
    try {
      const addr = rejectServer.address();
      assert.ok(addr && typeof addr !== "string", "Expected ephemeral local TCP port");
      const testFeedUrl = `https://127.0.0.1:${addr.port}/updates`;
      const updaterAdapter = createTextingAutoUpdaterAdapter({
        currentVersion: TEXTING_CONNECTOR_VERSION,
        feedUrl: testFeedUrl,
      });
      resolvedUpdater.autoDownload = true;
      try {
        await updaterAdapter.checkForUpdates();
      } catch (err) {
        if (err instanceof TypeError) {
          throw err;
        }
      }
      assert.equal(resolvedUpdater.autoDownload, false);
      assert.equal(resolvedUpdater.allowDowngrade, false);
      if (typeof resolvedUpdater.getFeedURL === "function") {
        assert.ok(resolvedUpdater.getFeedURL());
      }
    } finally {
      await new Promise<void>((resolve) => rejectServer.close(() => resolve()));
    }

    return {
      ok: true,
      app: APP_NAME,
      platform: platformKind,
      electron: process.versions.electron,
      protocolVersion: INGESTION_SCHEMA_VERSION,
      safeStorageAvailable,
      storeOk: true,
      chatDbProbeOk: true,
      contactsHelperPathOk,
      uiSandboxOk: true,
      updaterOk: true,
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

if (process.env.MNEVIE_ELECTRON_SMOKE === "1") {
  app.on("window-all-closed", () => {
    // Keep smoke process alive after temporary BrowserWindow disposal until smoke checks complete.
  });

  const timeout = setTimeout(() => {
    console.error("Electron smoke timed out waiting for app.whenReady() / checks");
    app.exit(1);
  }, 20_000);

  void app
    .whenReady()
    .then(() => runTextingElectronSmoke())
    .then((summary) => {
      clearTimeout(timeout);
      console.log(JSON.stringify(summary));
      app.exit(0);
    })
    .catch((err) => {
      clearTimeout(timeout);
      console.error("Electron smoke failed:", err);
      app.exit(1);
    });
} else {
  let isQuitting = false;
  let activeHandle: TextingConnectorServiceHandle | null = null;
  let controlWindow: ReturnType<typeof createControlWindowController> | null = null;

  const crashReporter = createContentFreeCrashReporter({
    appId: TEXTING_CONNECTOR_APP_ID,
    clientVersion: TEXTING_CONNECTOR_VERSION,
    getContext: () => {
      const ui = activeHandle?.getUiState();
      return {
        installationId: ui?.installationId ?? null,
        deviceId: ui?.deviceKey ?? "unregistered",
        counters: ui
          ? {
              queuedEvents: ui.queuedEvents,
              queueAgeSec: ui.queueAgeSec,
            }
          : undefined,
      };
    },
    writeReport: (report) => {
      const crashDir = activeHandle?.adapters?.paths.crashDir;
      if (!crashDir) return;
      fs.mkdirSync(crashDir, { recursive: true, mode: 0o700 });
      const stamp = report.occurredAt.replace(/[:.]/g, "-");
      const filePath = path.join(crashDir, `crash-${stamp}.json`);
      fs.writeFileSync(filePath, JSON.stringify(report, null, 2), { mode: 0o600 });
    },
  });

  process.on("uncaughtException", (err) => {
    void crashReporter.captureException(err).catch(() => {});
  });
  process.on("unhandledRejection", (reason) => {
    void crashReporter.captureException(reason).catch(() => {});
  });

  app.on("window-all-closed", () => {
    // Keep menu-bar / tray daemon alive when windows close.
  });

  app.on("before-quit", (event) => {
    if (!isQuitting) {
      isQuitting = true;
      event.preventDefault();
      controlWindow?.dispose();
      void Promise.resolve(activeHandle?.stop())
        .catch(() => {})
        .finally(() => {
          app.quit();
        });
    }
  });

  app.on("activate", () => {
    void controlWindow?.open("overview");
  });

  void app
    .whenReady()
    .then(async () => {
      const handle = await startTextingConnectorService();
      if (!handle.acquired) {
        isQuitting = true;
        app.exit(0);
        return;
      }
      activeHandle = handle;
      controlWindow = createControlWindowController({
        service: handle,
        isQuitting: () => isQuitting,
      });
      handle.setWindowOpener((tab) => controlWindow!.open(tab));

      const uiState = handle.getUiState();
      if (uiState.fdaStatus !== "granted" || uiState.authState !== "authenticated") {
        await controlWindow.open("onboarding");
      }
    })
    .catch((err) => {
      void crashReporter.captureException(err).catch(() => {});
      console.error("Texting connector startup failed:", err);
      app.exit(1);
    });
}
