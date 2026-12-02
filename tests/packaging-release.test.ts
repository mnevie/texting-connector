import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildPackageReleasePlan } from "../scripts/package-release.mjs";

describe("Release packaging config, entitlements & script plan", () => {
  it("ships macOS hardened runtime entitlements (including addressbook) and release electron-builder config", () => {
    const plist = fs.readFileSync(path.resolve("build/entitlements.mac.plist"), "utf8");
    const inheritPlist = fs.readFileSync(
      path.resolve("build/entitlements.mac.inherit.plist"),
      "utf8",
    );
    for (const xml of [plist, inheritPlist]) {
      expect(xml).toContain("com.apple.security.cs.allow-jit");
      expect(xml).toContain("com.apple.security.cs.allow-unsigned-executable-memory");
      expect(xml).toContain("com.apple.security.cs.disable-library-validation");
      expect(xml).toContain("com.apple.security.personal-information.addressbook");
    }

    const releaseYml = fs.readFileSync(path.resolve("electron-builder.release.yml"), "utf8");
    expect(releaseYml).toContain("appId: com.mnevie.texting-connector");
    expect(releaseYml).toContain("productName: Mnevie Texting Connector");
    expect(releaseYml).toContain("asar: true");
    expect(releaseYml).toContain('- "**/*.node"');
    expect(releaseYml).toContain("from: dist/native");
    expect(releaseYml).toContain("to: native");
    expect(releaseYml).toContain("hardenedRuntime: true");
    expect(releaseYml).toContain("entitlements: build/entitlements.mac.plist");
    expect(releaseYml).toContain("entitlementsInherit: build/entitlements.mac.inherit.plist");
    expect(releaseYml).toContain("NSContactsUsageDescription");
    expect(releaseYml).toContain(
      "https://github.com/mnevie/texting-connector/releases/latest/download",
    );
  });

  it("computes conditional Apple/Windows signing & notarization plans cleanly", () => {
    const macUnsigned = buildPackageReleasePlan("macos", {});
    expect(macUnsigned.signed).toBe(false);
    expect(macUnsigned.notarized).toBe(false);
    expect(macUnsigned.args).toContain("-c.mac.identity=null");
    expect(macUnsigned.args).toContain("-c.mac.notarize=false");
    expect(macUnsigned.envOverrides.CSC_IDENTITY_AUTO_DISCOVERY).toBe("false");

    const macSignedApiKey = buildPackageReleasePlan("macos", {
      CSC_LINK: "base64-p12",
      CSC_KEY_PASSWORD: "pass",
      APPLE_API_KEY: "/tmp/AuthKey.p8",
      APPLE_API_KEY_ID: "KEY123",
      APPLE_API_ISSUER: "ISSUER123",
    });
    expect(macSignedApiKey.signed).toBe(true);
    expect(macSignedApiKey.notarized).toBe(true);
    expect(macSignedApiKey.args).not.toContain("-c.mac.identity=null");
    expect(macSignedApiKey.args).not.toContain("-c.mac.notarize=false");

    const macSignedAppleId = buildPackageReleasePlan("macos", {
      CSC_LINK: "base64-p12",
      CSC_KEY_PASSWORD: "pass",
      APPLE_ID: "dev@example.com",
      APPLE_APP_SPECIFIC_PASSWORD: "app-pw",
      APPLE_TEAM_ID: "TEAM123",
    });
    expect(macSignedAppleId.signed).toBe(true);
    expect(macSignedAppleId.notarized).toBe(true);
  });
});
