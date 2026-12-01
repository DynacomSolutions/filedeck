#!/usr/bin/env node
// Uploads a signed Android App Bundle for solutions.dynacom.filedeck to a Google Play
// track through the Google Play Developer API. Zero external dependencies (Node 20+).
//
//   PLAY_SERVICE_ACCOUNT_JSON_BASE64=... node desktop/scripts/play-publish.mjs \
//     --aab desktop/android/app/build/outputs/bundle/release/app-release.aab \
//     --version-code 101 --version-name 0.10.1 [--track internal|alpha] [--dry-run]

import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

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

const fail = (message) => {
  console.error(`play-publish: ${message}`);
  process.exit(1);
};

if (!TRACKS.includes(track)) fail(`--track must be one of ${TRACKS.join(", ")}`);
if (!Number.isInteger(versionCode) || versionCode < 1) fail("--version-code must be a positive integer");
if (!aab) fail("--aab is required");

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
