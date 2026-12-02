import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { INGESTION_SCOPES } from "@mnevie/ingestion-protocol";
import {
  createDirectoryAppPaths,
  createInMemoryLoginItemAdapter,
  createInMemorySecretStore,
  createNoopTrayAdapter,
  createNoopUpdaterAdapter,
  type NotificationOptions,
  type PlatformAdapters,
} from "@mnevie/connector-kit/platform";
import { InMemoryIngestionMockServer } from "@mnevie/connector-kit/testing";
import type { ContactsLookupPort } from "../src/contacts/contacts-adapter.js";
import { unixMsToCocoaNanoseconds } from "../src/reader/chat-db-reader.js";
import {
  TEXTING_CONNECTOR_APP_ID,
  TEXTING_CONNECTOR_VERSION,
  loadElectronAutoUpdater,
  startTextingConnectorService,
} from "../src/runtime/texting-connector-service.js";
import { createSyntheticChatDb, createTempChatDbPath } from "./helpers/synthetic-chat-db.js";

function createTestAdapters(
  tempDir: string,
  options: { notifications?: NotificationOptions[] } = {},
): PlatformAdapters {
  const paths = createDirectoryAppPaths(tempDir);
  const secretStore = createInMemorySecretStore();
  return {
    info: {
      platform: "macos",
      kind: "macos",
      arch: "arm64",
      osVersion: "15.0.0",
      osRelease: "24.0.0",
      deviceName: "Test-MacBook-Pro",
    },
    paths,
    secretStore,
    tray: createNoopTrayAdapter(),
    loginItem: createInMemoryLoginItemAdapter(),
    notifications: {
      isSupported: () => true,
      show: (n) => {
        options.notifications?.push(n);
      },
    },
    permissions: {
      getSettingsUrl: (kind) =>
        kind === "full_disk_access"
          ? "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
          : "x-apple.systempreferences:com.apple.preference.security?Privacy_Contacts",
      openSettings: async () => true,
    },
    updater: createNoopUpdaterAdapter(),
    openExternalUrl: async () => {},
    acquireSingleInstanceLock: () => ({
      acquired: true,
      release: () => {},
    }),
  };
}

function makeNoContactsAdapter(status: "denied" | "not_determined" = "not_determined"): ContactsLookupPort {
  return {
    getAuthorizationStatus: async () => status,
    requestAccess: async () => status,
    loadContacts: async () => ({ status, contacts: [] }),
    getSettingsUrl: () =>
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Contacts",
  };
}

function seedChatAndMessage(
  db: ReturnType<typeof createSyntheticChatDb>,
  params: {
    chatGuid: string;
    chatIdentifier: string;
    chatStyle: number;
    chatTitle?: string | null;
    handleIdStr: string;
    msgGuid: string;
    msgText: string;
    dateMs: number;
    isFromMe?: boolean;
  },
): { chatRowId: number; msgRowId: number } {
  let handle = db
    .prepare<[string], { ROWID: number }>("SELECT ROWID FROM handle WHERE id = ?")
    .get(params.handleIdStr);
  if (!handle) {
    const res = db
      .prepare("INSERT INTO handle (id, country, service) VALUES (?, 'us', 'iMessage')")
      .run(params.handleIdStr);
    handle = { ROWID: Number(res.lastInsertRowid) };
  }

  let chat = db
    .prepare<[string], { ROWID: number }>("SELECT ROWID FROM chat WHERE guid = ?")
    .get(params.chatGuid);
  if (!chat) {
    const res = db
      .prepare(
        `INSERT INTO chat (guid, style, chat_identifier, service_name, display_name, last_addressed_handle, account_login)
         VALUES (?, ?, ?, 'iMessage', ?, '+15550000001', 'p:+15550000001')`,
      )
      .run(params.chatGuid, params.chatStyle, params.chatIdentifier, params.chatTitle ?? null);
    chat = { ROWID: Number(res.lastInsertRowid) };
    db.prepare("INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (?, ?)").run(
      chat.ROWID,
      handle.ROWID,
    );
  }

  const dateCocoa = unixMsToCocoaNanoseconds(params.dateMs);
  const msgRes = db
    .prepare(
      `INSERT INTO message (guid, text, handle_id, service, date, is_from_me, item_type)
       VALUES (?, ?, ?, 'iMessage', ?, ?, 0)`,
    )
    .run(params.msgGuid, params.msgText, handle.ROWID, dateCocoa, params.isFromMe ? 1 : 0);
  const msgRowId = Number(msgRes.lastInsertRowid);
  db.prepare(
    "INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?, ?, ?)",
  ).run(chat.ROWID, msgRowId, dateCocoa);

  return { chatRowId: chat.ROWID, msgRowId };
}

describe("TextingConnectorService multi-Mac runtime & lifecycle", () => {
  it("persists per-Mac UUID deviceKey across restarts, syncs chats/messages/backfill/resync, and scrubs excluded spool rows", async () => {
    const userDir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-txt-svc-"));
    const tempChatDb = createTempChatDbPath();
    const server = new InMemoryIngestionMockServer();
    const httpServer = await server.startHttpServer();
    let nowMs = Date.parse("2026-12-01T12:00:00.000Z");

    try {
      const db = createSyntheticChatDb(tempChatDb.dbPath, "sequoia_15");
      // Historical message 2 days ago (eligible only on backfill)
      seedChatAndMessage(db, {
        chatGuid: "iMessage;-;+15552345678",
        chatIdentifier: "+15552345678",
        chatStyle: 45,
        handleIdStr: "+15552345678",
        msgGuid: "msg-hist-1",
        msgText: "Historical message",
        dateMs: nowMs - 2 * 86_400_000,
      });
      seedChatAndMessage(db, {
        chatGuid: "iMessage;+;chat_excluded_grp",
        chatIdentifier: "chat_excluded_grp",
        chatStyle: 43,
        chatTitle: "Private Excluded Group",
        handleIdStr: "+15559876543",
        msgGuid: "msg-excl-1",
        msgText: "Secret message should be excluded",
        dateMs: nowMs - 60_000,
      });

      const instId = "inst_txt_1";
      const tok1 = "txt_test_tok_1";
      server.seedInstallation({
        installationId: instId,
        provider: "imessage",
        captureEnabled: true,
        generation: 1,
        minClientVersion: TEXTING_CONNECTOR_VERSION,
        revoked: false,
        tenantDeleted: false,
        filterMode: "opt_out",
        excludedConversationIds: ["iMessage;+;chat_excluded_grp"],
        attachmentsEnabledConversationIds: [],
        status: "connected",
      });
      server.seedToken({
        token: tok1,
        installationId: instId,
        generation: 1,
        scopes: [...INGESTION_SCOPES],
      });

      const contactsAdapter: ContactsLookupPort = {
        getAuthorizationStatus: async () => "authorized",
        requestAccess: async () => "authorized",
        loadContacts: async () => ({
          status: "authorized",
          contacts: [
            {
              externalId: "c1",
              displayName: "Alex Rivera",
              phones: ["+15552345678"],
              emails: [],
            },
          ],
        }),
        getSettingsUrl: () =>
          "x-apple.systempreferences:com.apple.preference.security?Privacy_Contacts",
      };

      const adapters1 = createTestAdapters(userDir);
      const svc1 = await startTextingConnectorService({
        baseUrl: httpServer.url,
        personalToken: tok1,
        chatDbPath: tempChatDb.dbPath,
        contactsAdapter,
        adapters: adapters1,
        secretStore: adapters1.secretStore,
        now: () => nowMs,
        watchChatDb: false,
        pollIntervalMs: 0,
        resyncIntervalMs: 0,
        policyPollIntervalMs: 60_000,
        drainIntervalMs: 60_000,
        heartbeatIntervalMs: 60_000,
        commandPollIntervalMs: 60_000,
      });

      const state1 = svc1.getUiState();
      const firstDeviceKey = state1.deviceKey;
      expect(firstDeviceKey).toMatch(/^[0-9a-f-]{36}$/i);
      expect(state1.fdaStatus).toBe("granted");
      expect(state1.schemaSupported).toBe(true);
      expect(state1.contactsStatus).toBe("authorized");
      expect(state1.contactsCount).toBe(1);
      expect(state1.chats).toHaveLength(2);
      expect(
        state1.chats.find((c) => c.externalId === "iMessage;+;chat_excluded_grp")
          ?.effectiveExcluded,
      ).toBe(true);
      expect(
        state1.chats.every((c) => c.effectiveAttachmentsEnabled === false),
      ).toBe(true);

      // Drain initial events (account.profile, address_book identity.observed, conversation.upserted incl. T09 excluded)
      await svc1.runtime!.drainNow();
      const initialEvents = server.getStoredEvents(instId).map((r) => r.event);
      expect(initialEvents.some((e) => e.kind === "identity.observed" && e.source === "address_book")).toBe(true);
      const exclConv = initialEvents.find(
        (e) =>
          e.kind === "conversation.upserted" &&
          e.conversation.externalId === "iMessage;+;chat_excluded_grp",
      );
      expect(exclConv).toBeDefined();
      if (exclConv?.kind === "conversation.upserted") {
        expect(exclConv.excluded).toBe(true);
        expect("members" in exclConv).toBe(false);
        expect("rosterComplete" in exclConv).toBe(false);
      }

      // Live new message arrives
      nowMs += 5_000;
      const { msgRowId: liveRowId } = seedChatAndMessage(db, {
        chatGuid: "iMessage;-;+15552345678",
        chatIdentifier: "+15552345678",
        chatStyle: 45,
        handleIdStr: "+15552345678",
        msgGuid: "msg-live-1",
        msgText: "Live incoming message",
        dateMs: nowMs,
      });
      await svc1.syncNow();

      // Consistency resync catches edit on that message
      nowMs += 5_000;
      db.prepare("UPDATE message SET text = ?, date_edited = ? WHERE ROWID = ?").run(
        "Live incoming message (edited)",
        unixMsToCocoaNanoseconds(nowMs),
        liveRowId,
      );
      await svc1.resyncNow();
      await svc1.runtime!.drainNow();

      const afterLive = server.getStoredEvents(instId).map((r) => r.event);
      expect(
        afterLive.some(
          (e) =>
            e.kind === "message.created" &&
            e.sourceEventId === "msg-live-1" &&
            e.sender.displayName === "Alex Rivera",
        ),
      ).toBe(true);
      expect(
        afterLive.some(
          (e) =>
            e.kind === "message.edited" &&
            e.targetSourceEventId === "msg-live-1" &&
            e.message.text === "Live incoming message (edited)",
        ),
      ).toBe(true);

      // Catch-up backfill (3 days) emits history.started + historical message + history.completed
      await svc1.setSyncSettings({ mode: "backfill", backfillDays: 3 });
      await svc1.runtime!.drainNow();
      const afterBackfill = server.getStoredEvents(instId).map((r) => r.event);
      expect(afterBackfill.some((e) => e.kind === "history.started")).toBe(true);
      expect(afterBackfill.some((e) => e.kind === "history.completed")).toBe(true);
      expect(
        afterBackfill.some(
          (e) => e.kind === "message.created" && e.sourceEventId === "msg-hist-1",
        ),
      ).toBe(true);

      // Pause, enqueue local exclusion scrub, verify spool scrub + T09 metadata-only
      await svc1.pauseCapture();
      // Temporarily add a queued message directly in spool for chat +15552345678 then exclude it
      svc1.store!.enqueueSpoolEventBounded({
        sourceEventId: "msg-queued-to-scrub",
        kind: "message.created",
        payloadJson: JSON.stringify({
          sourceEventId: "msg-queued-to-scrub",
          kind: "message.created",
          occurredAt: new Date(nowMs).toISOString(),
          mode: "live",
          conversation: { externalId: "iMessage;-;+15552345678", type: "direct" },
          direction: "inbound",
          sender: { externalId: "+15552345678", identifiers: [] },
          message: { transport: "imessage", contentType: "text", text: "Queued before exclude" },
        }),
      });
      await svc1.toggleChatExcluded("iMessage;-;+15552345678", true);
      const spoolAfterExclude = svc1.store!.peekHeadSpoolEvents(20);
      expect(spoolAfterExclude.some((r) => r.sourceEventId === "msg-queued-to-scrub")).toBe(false);
      expect(
        spoolAfterExclude.some(
          (r) =>
            r.kind === "conversation.upserted" &&
            JSON.parse(r.payloadJson).excluded === true,
        ),
      ).toBe(true);

      // Diagnostics export writes 0o600 redacted file with deviceKey
      const diag = await svc1.exportDiagnostics();
      expect(diag.snapshot.appId).toBe(TEXTING_CONNECTOR_APP_ID);
      expect(diag.snapshot.deviceId).toBe(firstDeviceKey);
      const diagMode = fs.statSync(diag.filePath).mode & 0o777;
      expect(diagMode).toBe(0o600);

      // Stop and restart on same store: deviceKey MUST persist!
      await svc1.stop();
      const adapters2: PlatformAdapters = {
        ...createTestAdapters(userDir),
        secretStore: adapters1.secretStore,
      };
      const svc2 = await startTextingConnectorService({
        baseUrl: httpServer.url,
        personalToken: tok1,
        chatDbPath: tempChatDb.dbPath,
        contactsAdapter,
        adapters: adapters2,
        secretStore: adapters1.secretStore,
        now: () => nowMs,
        watchChatDb: false,
        pollIntervalMs: 0,
        resyncIntervalMs: 0,
        policyPollIntervalMs: 60_000,
        drainIntervalMs: 60_000,
        heartbeatIntervalMs: 60_000,
        commandPollIntervalMs: 60_000,
      });
      expect(svc2.getUiState().deviceKey).toBe(firstDeviceKey);

      // Disconnect & unlink wipes local store (including deviceKey)
      await svc2.disconnectAndUnlink();
      expect(svc2.getUiState().wiped).toBe(true);
      expect(fs.existsSync(adapters1.paths.dbPath)).toBe(false);
      await svc2.stop();
      db.close();
    } finally {
      await httpServer.close();
      tempChatDb.cleanup();
      fs.rmSync(userDir, { recursive: true, force: true });
    }
  });

  it("handles live FDA transition, fail-closed schema_unsupported, 426/403 reactions, and >24h offline nudge", async () => {
    const userDir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-txt-guards-"));
    const tempChatDb = createTempChatDbPath();
    const server = new InMemoryIngestionMockServer();
    const httpServer = await server.startHttpServer();
    const notifications: NotificationOptions[] = [];
    let nowMs = Date.parse("2026-12-01T12:00:00.000Z");

    try {
      const db = createSyntheticChatDb(tempChatDb.dbPath, "sonoma_14");
      seedChatAndMessage(db, {
        chatGuid: "iMessage;-;+15550002001",
        chatIdentifier: "+15550002001",
        chatStyle: 45,
        handleIdStr: "+15550002001",
        msgGuid: "msg-fda-1",
        msgText: "After FDA granted",
        dateMs: nowMs,
      });

      const instId = "inst_txt_guard_1";
      const tok = "txt_guard_tok";
      server.seedInstallation({
        installationId: instId,
        provider: "imessage",
        captureEnabled: true,
        generation: 1,
        minClientVersion: TEXTING_CONNECTOR_VERSION,
        revoked: false,
        tenantDeleted: false,
        filterMode: "opt_out",
        excludedConversationIds: [],
        attachmentsEnabledConversationIds: [],
        status: "connected",
      });
      server.seedToken({
        token: tok,
        installationId: instId,
        generation: 1,
        scopes: [...INGESTION_SCOPES],
      });

      let allowFda = false;
      const adapters = createTestAdapters(userDir, { notifications });
      const svc = await startTextingConnectorService({
        baseUrl: httpServer.url,
        personalToken: tok,
        chatDbPath: tempChatDb.dbPath,
        contactsAdapter: makeNoContactsAdapter("denied"),
        checkFullDiskAccessImpl: () =>
          allowFda
            ? { ok: true, status: "granted" }
            : {
                ok: false,
                status: "full_disk_access_denied",
                errorCode: "full_disk_access_denied",
                settingsUrl:
                  "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
                message: "operation not permitted",
              },
        adapters,
        secretStore: adapters.secretStore,
        now: () => nowMs,
        watchChatDb: false,
        fdaReprobeIntervalMs: 0,
        pollIntervalMs: 0,
        resyncIntervalMs: 0,
        policyPollIntervalMs: 60_000,
        drainIntervalMs: 60_000,
        heartbeatIntervalMs: 60_000,
        commandPollIntervalMs: 60_000,
      });

      expect(svc.getUiState().fdaStatus).toBe("full_disk_access_denied");
      expect(svc.getUiState().contactsStatus).toBe("denied");

      // Simulate user granting FDA in System Settings -> live re-probe succeeds
      allowFda = true;
      const grantedState = await svc.probeFullDiskAccess();
      expect(grantedState.fdaStatus).toBe("granted");
      expect(grantedState.schemaSupported).toBe(true);
      expect(grantedState.schemaFamily).toBe("sonoma_14");

      // Verify 426 MandatoryUpdateGate pauses without wiping
      server.setMinClientVersion(instId, "9.9.9");
      await svc.refreshPolicy();
      expect(svc.runtime!.updateGate.isIngestionPaused()).toBe(true);
      expect(svc.getUiState().shellStatus).toBe("update_required");
      expect(svc.getUiState().wiped).toBe(false);

      // Verify >24h offline nudge triggers once when capture is paused/offline > 24h
      server.setMinClientVersion(instId, TEXTING_CONNECTOR_VERSION);
      await svc.pauseCapture();
      svc.prefsStore!.markOfflineIfUnset(new Date(nowMs).toISOString());
      nowMs += 25 * 60 * 60 * 1000;
      const nudgedState = svc.getUiState();
      expect(nudgedState.offlineNudgeActive).toBe(true);
      expect(notifications).toHaveLength(1);

      // Verify 403 stale_generation wipes cleanly and preserves takeoverDisplaced
      server.advanceGeneration(instId);
      await svc.runtime!.sendHeartbeatNow();
      expect(svc.getUiState().wiped).toBe(true);
      expect(svc.getUiState().takeoverDisplaced).toBe(true);
      await svc.stop();
      db.close();

      // Verify fail-closed schema_unsupported when _SqliteDatabaseProperties is missing
      const brokenInstId = "inst_txt_broken_1";
      const brokenTok = "txt_broken_tok";
      server.seedInstallation({
        installationId: brokenInstId,
        provider: "imessage",
        captureEnabled: true,
        generation: 1,
        minClientVersion: TEXTING_CONNECTOR_VERSION,
        revoked: false,
        tenantDeleted: false,
        filterMode: "opt_out",
        excludedConversationIds: [],
        attachmentsEnabledConversationIds: [],
        status: "connected",
      });
      server.seedToken({
        token: brokenTok,
        installationId: brokenInstId,
        generation: 1,
        scopes: [...INGESTION_SCOPES],
      });

      const brokenDbPath = path.join(userDir, "broken-chat.db");
      const brokenDb = createSyntheticChatDb(brokenDbPath, "sonoma_14");
      brokenDb.exec("DROP TABLE _SqliteDatabaseProperties;");
      brokenDb.close();

      const brokenAdapters = createTestAdapters(path.join(userDir, "broken-app"));
      const brokenSvc = await startTextingConnectorService({
        baseUrl: httpServer.url,
        personalToken: brokenTok,
        chatDbPath: brokenDbPath,
        contactsAdapter: makeNoContactsAdapter("not_determined"),
        adapters: brokenAdapters,
        secretStore: brokenAdapters.secretStore,
        watchChatDb: false,
        fdaReprobeIntervalMs: 0,
        pollIntervalMs: 0,
        resyncIntervalMs: 0,
        policyPollIntervalMs: 60_000,
        drainIntervalMs: 60_000,
        heartbeatIntervalMs: 60_000,
        commandPollIntervalMs: 60_000,
      });
      const brokenState = brokenSvc.getUiState();
      expect(brokenState.schemaSupported).toBe(false);
      expect(brokenState.lastError).toBe("schema_unsupported");
      expect(brokenState.shellStatus).toBe("requires_reconnect");
      expect(brokenState.wiped).toBe(false);
      await brokenSvc.stop();
    } finally {
      await httpServer.close();
      tempChatDb.cleanup();
      fs.rmSync(userDir, { recursive: true, force: true });
    }
  });

  it("resolves electron-updater autoUpdater from both named and default-wrapped CJS ESM exports", async () => {
    const fakeUpdater = {
      autoDownload: false,
      allowDowngrade: false,
      checkForUpdates: vi.fn(),
      downloadUpdate: vi.fn(),
      quitAndInstall: vi.fn(),
    };
    const named = await loadElectronAutoUpdater(async () => ({ autoUpdater: fakeUpdater }));
    expect(named).toBe(fakeUpdater);

    const defaultWrapped = await loadElectronAutoUpdater(async () => ({
      default: { autoUpdater: fakeUpdater },
    }));
    expect(defaultWrapped).toBe(fakeUpdater);

    await expect(loadElectronAutoUpdater(async () => ({}))).rejects.toThrow(
      /did not expose autoUpdater/i,
    );
  });
});
