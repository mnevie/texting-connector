import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { checkBoundaries, ROOT } from "./check-boundaries.mjs";

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "mnevie-txt-boundary-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(
      {
        name: "mnevie-texting-connector",
        version: "0.1.0",
        private: true,
        type: "module",
        dependencies: {
          "@mnevie/ingestion-protocol": "0.2.0",
          "@mnevie/ingestion-client": "0.2.0",
        },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(dir, "src/index.ts"),
    'import { INGESTION_SCHEMA_VERSION } from "@mnevie/ingestion-protocol";\nexport const v = INGESTION_SCHEMA_VERSION;\n',
  );
  return dir;
}

test("clean repository passes boundary checks", () => {
  const result = checkBoundaries(ROOT);
  assert.ok(result.packageFilesChecked >= 1);
  assert.ok(result.sourceFilesChecked >= 1);
});

test("rejects Baileys in package.json and source imports", (t) => {
  const dir = makeTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const badTransportPkg = ["@whiskeysockets", "baileys"].join("/");
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(
      {
        name: "mnevie-texting-connector",
        version: "0.1.0",
        dependencies: { [badTransportPkg]: "7.0.0-rc14" },
      },
      null,
      2,
    ),
  );
  assert.throws(() => checkBoundaries(dir), /Forbidden WhatsApp\/Baileys dependency/);

  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "mnevie-texting-connector", version: "0.1.0" }, null, 2),
  );
  fs.writeFileSync(
    path.join(dir, "src/bad.ts"),
    ["import makeWASocket from \"", badTransportPkg, "\";\nexport const s = makeWASocket;\n"].join(""),
  );
  assert.throws(() => checkBoundaries(dir), /Forbidden WhatsApp\/Baileys dependency/);
});

test("rejects legacy WhatsApp JID literals", (t) => {
  const dir = makeTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(
    path.join(dir, "src/jid.ts"),
    `export const jid = "15551234567@${["s", "whatsapp", "net"].join(".")}";\n`,
  );
  assert.throws(() => checkBoundaries(dir), /legacy WhatsApp JID literal/);
});

test("rejects private @mnevie imports and mnevie/app service names", (t) => {
  const dir = makeTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const privatePkg = ["@mnevie", "db"].join("/");
  fs.writeFileSync(
    path.join(dir, "src/private.ts"),
    `import { db } from "${privatePkg}";\nexport const x = db;\n`,
  );
  assert.throws(() => checkBoundaries(dir), /Forbidden private @mnevie package/);
  fs.unlinkSync(path.join(dir, "src/private.ts"));

  const appPkg = ["pipeline", "worker"].join("-");
  fs.writeFileSync(path.join(dir, "src/app-ref.ts"), `import "${appPkg}";\n`);
  assert.throws(() => checkBoundaries(dir), /Forbidden internal mnevie\/app reference/);
});

test("rejects internal URLs, GCP project IDs, secrets, and personal PII", (t) => {
  const dir = makeTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(
    path.join(dir, "src/cluster.ts"),
    `export const url = "http://service.default.${["svc", "cluster", "local"].join(".")}:3006";\n`,
  );
  assert.throws(() => checkBoundaries(dir), /internal cluster domain/);
  fs.unlinkSync(path.join(dir, "src/cluster.ts"));

  fs.writeFileSync(
    path.join(dir, "src/gcp.ts"),
    `export const proj = "${["mnevie-prod", "d9e7"].join("-")}";\n`,
  );
  assert.throws(() => checkBoundaries(dir), /hardcoded GCP project ID/);
  fs.unlinkSync(path.join(dir, "src/gcp.ts"));

  fs.writeFileSync(
    path.join(dir, "src/secret.ts"),
    `export const tok = "${["mnevie", "ing"].join("_")}_secretValue123456";\n`,
  );
  assert.throws(() => checkBoundaries(dir), /Mnevie ingestion token literal/);
  fs.unlinkSync(path.join(dir, "src/secret.ts"));

  fs.writeFileSync(
    path.join(dir, "src/pii.ts"),
    `export const email = "alice@${["gmail", "com"].join(".")}";\n`,
  );
  assert.throws(() => checkBoundaries(dir), /personal email PII/);
  fs.unlinkSync(path.join(dir, "src/pii.ts"));

  fs.writeFileSync(
    path.join(dir, "src/phone.ts"),
    `export const phone = "${["+1", "4155550199"].join("")}";\n`,
  );
  assert.throws(() => checkBoundaries(dir), /non-synthetic E\.164 phone PII/);
});
