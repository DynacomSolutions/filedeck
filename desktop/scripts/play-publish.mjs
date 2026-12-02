#!/usr/bin/env node
// Uploads a signed Android App Bundle for solutions.dynacom.filedeck to a Google Play
// track through the Google Play Developer API. Zero external dependencies (Node 20+).
//
//   PLAY_SERVICE_ACCOUNT_JSON_BASE64=... node desktop/scripts/play-publish.mjs \
//     --aab desktop/android/app/build/outputs/bundle/release/app-release.aab \
//     --version-code 101 --version-name 0.10.1 [--track internal|alpha] [--dry-run]
//     [--icon desktop/android/play-store-icon.png] [--locales en-GB,en-US] [--listing-only]
//
// Inside the same edit it also sets the store listing (title, descriptions) and the 512x512 app icon for each
// locale. With --listing-only no bundle is uploaded and no release is made: only the listing and icon change.

import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

const SHORT_DESCRIPTION = "Browse, inspect disk usage, and sync files across your devices.";
const FULL_DESCRIPTION = [
  "FileDeck helps you manage files on all your devices.",
  "",
  "- Browse files and folders on your servers and computers.",
  "- See which folders use the most disk space.",
  "- Sync files between your devices.",
  "- Open one FileDeck view of many machines.",
  "",
  "FileDeck keeps your files on your own devices.",
].join("\n");

const PACKAGE = "solutions.dynacom.filedeck";
const API = "https://androidpublisher.googleapis.com";
const TRACKS = ["internal", "alpha"];

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const dryRun = args.includes("--dry-run");
const track = opt("track", "internal");
const aab = opt("aab");
const versionCode = Number(opt("version-code", process.env.FILEDECK_VERSION_CODE || "100"));
const versionName = opt("version-name", process.env.FILEDECK_VERSION_NAME || "0.10.1");
const requestedStatus = opt("status");
const listingOnly = args.includes("--listing-only");
const icon = opt("icon");
const locales = opt("locales", "en-GB,en-US").split(",").map((l) => l.trim()).filter(Boolean);

const fail = (message) => {
  console.error(`play-publish: ${message}`);
  process.exit(1);
};

if (!TRACKS.includes(track)) fail(`--track must be one of ${TRACKS.join(", ")}`);
if (!Number.isInteger(versionCode) || versionCode < 1) fail("--version-code must be a positive integer");
if (!aab && !listingOnly) fail("--aab is required (or use --listing-only)");
if (locales.length === 0) fail("--locales needs at least one language");

const encoded = process.env.PLAY_SERVICE_ACCOUNT_JSON_BASE64;
if (!encoded) fail("PLAY_SERVICE_ACCOUNT_JSON_BASE64 is not set");
const account = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));

const b64url = (data) => Buffer.from(data).toString("base64url");

async function request(method, url, { token, body, type } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = type ?? "application/json";
  const response = await fetch(url, { method, headers, body });
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text.slice(0, 300) };
  }
  if (!response.ok) {
    const reason = data.error?.message ?? data.error_description ?? data.raw ?? response.statusText;
    throw new Error(`${method} ${new URL(url).pathname}: ${response.status} ${reason}`);
  }
  return data;
}

async function accessToken() {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = [
    b64url(JSON.stringify({ alg: "RS256", typ: "JWT" })),
    b64url(
      JSON.stringify({
        iss: account.client_email,
        scope: "https://www.googleapis.com/auth/androidpublisher",
        aud: account.token_uri,
        iat: now,
        exp: now + 600,
      }),
    ),
  ].join(".");
  const signature = createSign("RSA-SHA256").update(unsigned).sign(account.private_key).toString("base64url");
  const form = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: `${unsigned}.${signature}`,
  });
  const data = await request("POST", account.token_uri, {
    body: form.toString(),
    type: "application/x-www-form-urlencoded",
  });
  return data.access_token;
}

const token = await accessToken();
const edits = `${API}/androidpublisher/v3/applications/${PACKAGE}/edits`;
const edit = (await request("POST", edits, { token, body: "{}" })).id;
let committed = false;

try {
  const listingUrl = (language) => `${edits}/${edit}/listings/${language}`;
  let existing = [];
  try {
    existing = ((await request("GET", `${edits}/${edit}/listings`, { token })).listings ?? []).map((l) => l.language);
  } catch (error) {
    console.log(`could not list existing listings: ${error.message}`);
  }
  const targets = [...new Set([...existing, ...locales])];
  const iconBytes = icon ? readFileSync(icon) : null;
  if (iconBytes) {
    const ok = iconBytes.length <= 1024 * 1024 && iconBytes.readUInt32BE(16) === 512 && iconBytes.readUInt32BE(20) === 512;
    if (!ok) throw new Error(`${icon} must be a 512x512 PNG of at most 1024 KB`);
  }
  for (const language of targets) {
    await request("PUT", listingUrl(language), {
      token,
      body: JSON.stringify({ language, title: "FileDeck", shortDescription: SHORT_DESCRIPTION, fullDescription: FULL_DESCRIPTION }),
    });
    console.log(`listing set for ${language}`);
    if (iconBytes) {
      await request("DELETE", `${listingUrl(language)}/icon`, { token }).catch((error) => {
        if (!/\b404\b/.test(error.message)) throw error;
      });
      await request(
        "POST",
        `${API}/upload/androidpublisher/v3/applications/${PACKAGE}/edits/${edit}/listings/${language}/icon?uploadType=media`,
        { token, body: iconBytes, type: "image/png" },
      );
      console.log(`icon uploaded for ${language}`);
    }
  }

  if (listingOnly) {
    if (dryRun) {
      await request("POST", `${edits}/${edit}:validate`, { token });
    } else {
      await request("POST", `${edits}/${edit}:commit`, { token });
      committed = true;
    }
    console.log(dryRun ? "dry run: Play accepted the listing" : "listing updated");
    process.exit(0);
  }

  const held = ((await request("GET", `${edits}/${edit}/bundles`, { token })).bundles ?? []).map((b) => b.versionCode);
  console.log(`bundles on Play: ${held.join(", ") || "none"}`);
  if (!held.includes(versionCode)) {
    const uploaded = await request(
      "POST",
      `${API}/upload/androidpublisher/v3/applications/${PACKAGE}/edits/${edit}/bundles?uploadType=media`,
      { token, body: readFileSync(aab), type: "application/octet-stream" },
    );
    if (uploaded.versionCode !== versionCode) {
      throw new Error(`uploaded bundle has version code ${uploaded.versionCode}, expected ${versionCode}`);
    }
    console.log(`uploaded bundle ${versionCode} (sha256 ${uploaded.sha256})`);
  } else {
    console.log(`bundle ${versionCode} is already on Play: reusing existing bundle`);
  }

  const release = {
    name: `${versionCode} (${versionName})`,
    versionCodes: [String(versionCode)],
    status: requestedStatus ?? "completed",
    releaseNotes: [{ language: "en-GB", text: `FileDeck ${versionName} internal testing build.` }],
  };

  const finish = async () => {
    await request("PUT", `${edits}/${edit}/tracks/${track}`, {
      token,
      body: JSON.stringify({ track, releases: [release] }),
    });
    if (dryRun) {
      await request("POST", `${edits}/${edit}:validate`, { token });
    } else {
      await request("POST", `${edits}/${edit}:commit`, { token });
      committed = true;
    }
  };

  try {
    await finish();
  } catch (error) {
    if (committed || requestedStatus || !/draft/i.test(error.message)) throw error;
    console.log("Play reports a draft app: switching release status to draft");
    release.status = "draft";
    await finish();
  }

  console.log(
    dryRun
      ? `dry run: Play accepted ${release.name} (${release.status}) on ${track}`
      : `released ${release.name} (${release.status}) to ${track}`,
  );
} catch (error) {
  console.error(`play-publish: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (!committed) await request("DELETE", `${edits}/${edit}`, { token }).catch(() => {});
}
