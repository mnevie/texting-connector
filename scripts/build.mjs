import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPlatformKind } from "@mnevie/connector-kit/platform";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "dist");
const platformKind = getPlatformKind();
const isWindows = platformKind === "windows";

fs.rmSync(distDir, { recursive: true, force: true });

function runTsc(tsconfigFile) {
  const res = spawnSync("pnpm", ["exec", "tsc", "-p", tsconfigFile], {
    cwd: root,
    stdio: "inherit",
    shell: isWindows,
  });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

runTsc("tsconfig.build.json");
runTsc("tsconfig.ui.json");

const srcUiDir = path.join(root, "src", "ui");
const distUiDir = path.join(distDir, "ui");
fs.mkdirSync(distUiDir, { recursive: true });
for (const entry of fs.readdirSync(srcUiDir)) {
  if (entry.endsWith(".html") || entry.endsWith(".css")) {
    fs.copyFileSync(path.join(srcUiDir, entry), path.join(distUiDir, entry));
  }
}

const srcAssetsDir = path.join(root, "assets");
const distAssetsDir = path.join(distDir, "assets");
if (fs.existsSync(srcAssetsDir)) {
  fs.mkdirSync(distAssetsDir, { recursive: true });
  for (const entry of fs.readdirSync(srcAssetsDir)) {
    const srcPath = path.join(srcAssetsDir, entry);
    if (fs.statSync(srcPath).isFile()) {
      fs.copyFileSync(srcPath, path.join(distAssetsDir, entry));
    }
  }
}

const swiftHelperSrc = path.join(root, "native", "contacts-helper", "ContactsHelper.swift");
if (platformKind === "macos" && fs.existsSync(swiftHelperSrc)) {
  const distNativeDir = path.join(distDir, "native");
  const outBin = path.join(distNativeDir, "mnevie-contacts-helper");
  fs.mkdirSync(distNativeDir, { recursive: true });
  const swiftRes = spawnSync(
    "swiftc",
    [
      "-O",
      "-framework",
      "Contacts",
      "-framework",
      "Foundation",
      swiftHelperSrc,
      "-o",
      outBin,
    ],
    {
      cwd: root,
      stdio: "inherit",
      shell: false,
    },
  );
  if (swiftRes.error) {
    throw swiftRes.error;
  }
  if (swiftRes.status !== 0) {
    process.exit(swiftRes.status ?? 1);
  }
  fs.chmodSync(outBin, 0o755);
}
