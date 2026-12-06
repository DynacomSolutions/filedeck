import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { UserClaim } from "./identity.ts";

export const RUN_AS_PROBE = "/api/info";
export const RUN_AS_HEADER = "x-filedeck-run-as";
export const RUN_AS_ATTESTATION = /^[a-f0-9]{64}$/;

/** The key stays with one node. Create it only when a hub uses the binding protocol. */
export function runAsKey(stateDir: string, node: string): () => Buffer {
  const dir = path.join(stateDir || path.join(os.homedir(), ".local", "state", "filedeck"), "run-as");
  const file = path.join(dir, createHash("sha256").update(node).digest("hex") + ".key");
  let key: Buffer | undefined;
  return () => (key ??= loadKey(dir, file));
}

function loadKey(dir: string, file: string): Buffer {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const owner = process.getuid?.();
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== owner || (stat.mode & 0o777) !== 0o700) throw new Error("unsafe run-as key directory");
  const read = () => {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.uid !== owner || (st.mode & 0o777) !== 0o600 || st.size !== 32) throw new Error("unsafe run-as key file");
      const key = fs.readFileSync(fd);
      if (key.length !== 32) throw new Error("invalid run-as key file");
      return key;
    } finally {
      fs.closeSync(fd);
    }
  };
  try {
    return read();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  // Publish a complete key without replacing the winner of a concurrent start.
  const tmp = file + "." + randomBytes(16).toString("hex");
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, randomBytes(32));
    fs.fsyncSync(fd);
    try {
      fs.linkSync(tmp, file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const parent = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      fs.fsyncSync(parent);
    } finally {
      fs.closeSync(parent);
    }
    return read();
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
