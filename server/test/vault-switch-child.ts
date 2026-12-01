// Child of vault-switch.test.ts: holds the vault writer role until it is killed.
import { VaultSwitch } from "../src/vault-switch.ts";

const [file, key, url] = process.argv.slice(2) as [string, string, string];
const sw = new VaultSwitch({ file, secret: key, peerUrl: url, log: () => undefined });
sw.put("n", "/child.zip", "pw");
console.log(sw.isWriter ? "writer" : "follower");
setInterval(() => undefined, 1000);
