import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { UserClaim } from "./identity.ts";

export const RUN_AS_PROBE = "/api/info";
export const RUN_AS_HEADER = "x-filedeck-run-as";
export const RUN_AS_ATTESTATION = /^[a-f0-9]{64}$/;

export interface RunAsStore {
  key(create: boolean): Buffer | undefined;
  bind(claim: UserClaim, uid: number): boolean;
}

/** Keep the key and UID bindings under the node's private state directory. */
export function runAsStore(stateDir: string, node: string): RunAsStore {
  const dir = path.join(stateDir || path.join(os.homedir(), ".local", "state", "filedeck"), "run-as");
  const nodeHash = createHash("sha256").update(node).digest("hex");
  const keyFile = path.join(dir, nodeHash + ".key");
  const bindings = path.join(dir, nodeHash + ".uids");
  return {
    key(create) {
      privateDir(dir);
      const key = readPrivateFile(keyFile, 32);
      return key ?? (create ? publishFile(keyFile, randomBytes(32)) : undefined);
    },
    bind(claim, uid) {
      privateDir(dir);
      privateDir(bindings);
      const account = createHash("sha256").update(JSON.stringify([claim.name, claim.epoch])).digest("hex");
      const file = path.join(bindings, account);
      const stored = readPrivateFile(file, 4);
      if (stored) return stored.readUInt32BE() === uid;
      // The hub can fail to save a probe. Record the UID when it presents the signed binding.
      if (claim.runAsAttestation === null) return true;
      // A key from an earlier release can have live hub bindings without a record here.
      // Only a verified attestation or a binding probe can initialise these accounts.
      if (claim.runAsAttestation === undefined && readPrivateFile(keyFile, 32)) return false;
      const value = Buffer.alloc(4);
      value.writeUInt32BE(uid);
      return publishFile(file, value).readUInt32BE() === uid;
    },
  };
}

function privateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) throw new Error("unsafe run-as directory");
}

function readPrivateFile(file: string, size: number): Buffer | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid?.() || (st.mode & 0o777) !== 0o600 || st.size !== size) throw new Error("unsafe run-as file");
    const value = fs.readFileSync(fd);
    if (value.length !== size) throw new Error("invalid run-as file");
    return value;
  } finally {
    fs.closeSync(fd);
  }
}

function publishFile(file: string, value: Buffer): Buffer {
  // Publish a complete file and retain the winner of a concurrent write.
  const tmp = file + "." + randomBytes(16).toString("hex");
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, value);
    fs.fsyncSync(fd);
    try {
      fs.linkSync(tmp, file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const parent = fs.openSync(path.dirname(file), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      fs.fsyncSync(parent);
    } finally {
      fs.closeSync(parent);
    }
    const stored = readPrivateFile(file, value.length);
    if (!stored) throw new Error("run-as file disappeared");
    return stored;
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(tmp);
  }
}

export function attestRunAs(key: Buffer, claim: UserClaim, uid: number): Buffer {
  return createHmac("sha256", key).update(JSON.stringify(["filedeck-run-as-v1", claim.epoch, claim.name, claim.runAs, uid])).digest();
}

export function matchesRunAs(attestation: string, expected: Buffer): boolean {
  return RUN_AS_ATTESTATION.test(attestation) && timingSafeEqual(Buffer.from(attestation, "hex"), expected);
}


/** Sign a cleanup response for the node and the exact claim sent by the hub. */
export function cleanupRunAsProof(token: string, node: string, claim: string, binding: string): string {
  const key = createHash("sha256").update(token).digest();
  const mac = createHmac("sha256", key).update(JSON.stringify(["filedeck-cleanup-run-as-v1", node, claim, binding])).digest("hex");
  return `${binding}.${mac}`;
}

export function verifyCleanupRunAsProof(token: string, node: string, claim: string, proof: string, expected: string | null): string | undefined {
  const [binding, mac, extra] = proof.split(".");
  if (binding === undefined || mac === undefined || extra !== undefined || !RUN_AS_ATTESTATION.test(mac)) return;
  if (expected === null ? !RUN_AS_ATTESTATION.test(binding) : binding !== expected) return;
  const want = cleanupRunAsProof(token, node, claim, binding);
  if (timingSafeEqual(Buffer.from(proof), Buffer.from(want))) return binding;
}
