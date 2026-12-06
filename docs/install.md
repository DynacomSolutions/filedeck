# Install with Helm

Download the chart archive attached to the [latest GitHub release](https://github.com/DynacomSolutions/filedeck/releases), then install it without overrides to try the default configuration:

```sh
helm install filedeck ./filedeck-0.3.39.tgz -n filedeck --create-namespace
kubectl -n filedeck port-forward svc/filedeck 8080:80   # then open http://127.0.0.1:8080
```

Each published release adds the immutable git tag `vX.Y.Z` and the chart archive. A release does not move any other tag and does not deploy anything. Pin an Argo CD deployment to a release tag (`targetRevision: vX.Y.Z`) and set `image.tag` to the same version in the same change. Never track a moving ref such as `stable` or `main`: it rolls the deployment on its own, at the moment of the release. The `stable` tag that older releases moved is frozen at v0.8.4 and is not updated any more (see [RELEASING.md](../RELEASING.md)).

The defaults give one agent (`local`, any node) that browses the node's filesystem. Values you will most likely set (all documented in `k8s/values.yaml`):

| Value | Meaning |
|---|---|
| `image.repository`, `image.tag`, `image.digest` | The image; a `digest` wins over `tag` |
| `nodes[]` | One agent each: `name` (shown in the UI) and `nodeName` (Kubernetes node; empty = any) |
| `agent.stagger` | Under Argo CD, roll agents one at a time (agent N in sync wave N+1, in `nodes` order); default on, ignored by plain Helm |
| `agent.indexHostPath`, `nodes[].indexHostPath` | Host folder of the compare index (default `/var/lib/filedeck`); a node can set its own, for example `/home/filedeck` on a node with a small root partition. The folder is created on first start. The path inside the container does not change |
| `agent.readOnlyPaths` | Virtual paths no agent may change (default `/proc`, `/sys`) |
| `agentToken.secretName`, `agentToken.generate` | Shared hub-to-agent token: name an existing Secret, or set `generate: true` and a hook Job creates a random one (never rotated); empty and off = none |
| `hub.networkPolicy.enabled`, `hub.networkPolicy.from` | Optional NetworkPolicy for the hub: only the listed peers (for example your ingress controller) may connect; off by default |
| `auth.enabled`, `auth.workers.*`, `auth.agentMemoryLimit` | Sign-in; off by default (see [Turning sign-in on](#turning-sign-in-on)) |
| `auth.tailscale.*` | Sign-in with Tailscale: the headers source, the socket, the listed proxies and an optional tailscaled sidecar; all off by default (see [Tailscale sign-in](#tailscale-sign-in)) |
| `apiToken.secretName` | Existing Secret holding the read-only token for `filedeck du` (empty = feature off) |
| `vault.*` | Saved-password vault: key Secret, volume size and class, entry lifetime. `vault.keyJob` creates the key before the hub starts; check vault health after installation |
| `hub.nodeSelector` | Pin the hub (its vault volume is ReadWriteOnce) |
| `hub.affinity`, `hub.tolerations` | Hub scheduling; the chart adds a required pod affinity so a rolling update keeps both hubs on one node |
| `hub.strategy` | Hub rollout, default `RollingUpdate` (surge 1, unavailable 0); `Recreate` stops the old hub first |
| `sources[]` | Network sources (SFTP, WebDAV, S3, SMB) and the Secrets holding their credentials |
| `objectStores[]` | Object stores that speak the S3 API (HoardDB): `name`, `endpoint`, `region`, `existingSecret`. Read only, every bucket is a top folder. Off by default (see [Object stores](configuration.md#object-stores)) |
| `brand` | `name`, `title`, `icon`, `css` and `themeKey`; `cssContent` is chart-only (neutral "Filedeck" when empty) |
| `mapping.enabled`, `mapping.host` | Optional Emissary / Ambassador Mapping to the hub; with another ingress route to the `filedeck` Service yourself |
| `testSources.*` | Scratch SFTP, WebDAV, S3 and SMB servers for trying the sources (off; needs SealedSecret ciphertext in `testSources.sealed`) |

By default (sign-in off) agents run as root with the node's `/` mounted read-write, and there are no user accounts: keep the hub on a trusted network and leave the agent NetworkPolicy in place. Anything that can reach the hub can use it, so on a shared cluster also set `agentToken.generate: true` and `hub.networkPolicy` (the chart default allows any pod to reach the hub, so that a plain install works behind any ingress). Each agent is selected by the label `app.kubernetes.io/instance: <release>-agent-<name>`.

## Turning sign-in on

`auth.enabled: true` sets `FILEDECK_AUTH=on` on the hub and on every agent. It needs the agent token: set `agentToken.secretName` or `agentToken.generate: true`, or the chart refuses to render with `auth.enabled needs agentToken`. With sign-in on, each agent runs every signed-in request in a worker process as that person's own user (`auth.workers.max`, default 6 at once; `auth.workers.idleSeconds`, default 600), and each worker has a heap of up to 96 MiB. So the agent's memory limit rises from 512Mi to 1Gi (`auth.agentMemoryLimit`, which replaces `agent.resources.limits.memory`), and the agent container gets the `SYS_CHROOT` capability, which it uses only to run its account lookup helper inside the node's root (`/host`), with the node's own libc and NSS; the helper is run from the image, and nothing is written on the node. Virtual accounts need Landlock ABI 3 or newer on the node (Linux 6.2); the agent logs at start whether it has it. Keep the thumbnail and index folders as the chart sets them (see [Configuration](configuration.md)): pointing them at a shared folder such as `/tmp` makes every worker start fail. The agent sets the sticky bit on the chart's `/tmp` volume at start, because the workers' temporary folders are made there. With sign-in off, none of this is rendered.

### System sign-in (PAM)

System accounts sign in with the password or `authorized_keys` they have on the machines. The values are `auth.admins` (system user names that are administrators), `auth.authNodes` (machines asked, in order; empty = the order of `nodes`), `auth.pamService` (default `filedeck`), `auth.bootstrapAdmin.secretName` and `.key` (a Secret that holds `{"name": "...", "passwordHash": "..."}` for the first virtual administrator; make the hash with `filedeck hash-password`. It is used once: the hub records that in its auth database and does not make the account again, also when it has been deleted. Remove the value and the Secret after the first sign-in), `auth.session.idleSeconds` and `.maxSeconds`, and `auth.apiTokenAccount` (the account the `filedeck du` token acts as).

Each machine needs glibc for system sign-in: the PAM helper and the account lookup helper run inside the machine's own root with its libc and NSS. On a machine without glibc (Alpine, for example) the agent logs it and system sign-in is refused there.

You must install the PAM service file on each machine, as `/etc/pam.d/<auth.pamService>`; Filedeck writes nothing on the machine. It should include the machine's normal `auth` and `account` stacks. PAM sees each attempt as a remote login: the client's address (as the hub sees it) is `PAM_RHOST` and the TTY is `filedeck`, so `pam_access` rules for remote logins apply to it, and a rule for `LOCAL` does not match it (see [Security](security.md)). For the Debian layout (Debian, Ubuntu), `/etc/pam.d/filedeck`:

```
@include common-auth
@include common-account
```

For the Red Hat layout (RHEL, Fedora, Rocky, Alma), `/etc/pam.d/filedeck`:

```
auth     include system-auth
account  include system-auth
```

Use no `session` lines. Only one hidden password prompt is answered: a stack that asks for a second factor (a one-time code) fails the attempt. The name `root` (uid 0) never signs in.

### First steps after turning sign-in on

Before you turn it on, let the running hub jobs (copies, moves, syncs in the Jobs list) finish, or cancel them. A hub job saved while sign-in was off has no owner, and once sign-in is on each of its calls fails.

1. Sign in as the first administrator: the virtual account that `auth.bootstrapAdmin` creates, or a system user named in `auth.admins` (it needs the machine's PAM service, see above). Sign-in needs HTTPS.
2. Open the account menu (your name in the header) and choose "Accounts…".
3. Make the other accounts. A virtual account gets a password or keys, and for each machine it may use, the system user it runs as and its folders. It sees no machine and no folder you do not give it. A system user needs nothing on the hub: it signs in with the account it has on the machines, and sees only what that account may open. An administrator who does not act as root still sees the machine-wide views and the whole-node cleanup log (see [Node access check](node-access.md)).
4. Give network sources. A network source is open only to administrators until you give an account a grant for it (read only, or read and write). Give a system user a grant in the "System users" tab.
5. Passwords saved while sign-in was off serve nobody now. The Accounts view shows how many there are, and you may forget them.

6. Optional: sign-in with Tailscale (see [Tailscale sign-in](#tailscale-sign-in)).

If you are locked out: the bootstrap file is used once, so it cannot make a new first administrator. Add a system user to `auth.admins` (it signs in with PAM or its key) and upgrade the release, which restarts the hub. Or turn sign-in off for a moment (`auth.enabled: false`), which needs no account, fix the settings, and turn it on again. This can happen when the only administrator signs in with a Tailscale link and the Tailscale source stops working or is turned off: the link then counts for nothing until the source works again.

Every change to an account signs it out and cancels its running jobs. The hub waits for the machines before it answers, up to about 11 seconds when a machine is down (8 seconds for the machines, then up to 3 seconds to cancel jobs started with "act as root"). Any ingress, proxy or client timeout in front of the hub must therefore be above 15 seconds. The chart's Mapping has no request timeout; with another ingress, check its own timeout. See [Administrators](security.md#administrators) for what each change ends.

### Tailscale sign-in

A person on your tailnet can sign in with one click and no password, when an administrator has linked their tailnet login (for example `alice@github`), or a tag of their device (for example `tag:server`), to an account. See [Tailscale sign-in](security.md#tailscale-sign-in) for how it works and what it risks. It needs `auth.enabled: true`; the chart refuses to render with `auth.tailscale needs auth.enabled` otherwise. Everything here is off by default.

The hub serves plain HTTP, and sign-in needs HTTPS. So the hub is reached through a proxy that ends TLS, also on the tailnet. Set `hub.trustedProxies: 1` so that the hub reads `X-Forwarded-Proto` from it. You list the proxies that carry tailnet traffic in `auth.tailscale.proxies`. **A listed proxy must carry only tailnet traffic and must overwrite the Tailscale identity headers.** A proxy that also takes public traffic lets anyone sign in as any linked login.

**With a tailscaled sidecar (the socket source).** The chart adds a tailscaled container to the hub pod. It runs in userspace mode, with no added capability and no tun device, and its socket is in a folder that the hub container shares. The chart sets `FILEDECK_TAILSCALE_SOCKET` to it and adds `127.0.0.1/32` and `::1/128` to the listed proxies. It also sets `FILEDECK_TAILSCALE_LISTEN` to `127.0.0.2:<listenPort>` (`auth.tailscale.sidecar.listenPort`, default 8081): the hub reads an identity only on that listener, because tailscaled in userspace mode forwards other tailnet connections to `127.0.0.1` (see [Tailscale sign-in](security.md#tailscale-sign-in)). With `serve: true` (the default), tailscaled answers HTTPS on port 443 of its device and passes the requests to that listener. The sidecar uses the fixed UDP port `auth.tailscale.sidecar.udpPort` (default 41641, `tailscaled --port`) for direct tailnet connections. The chart refuses a port outside 1 to 65535. When `hub.mcp.enabled` is true and `hub.networkPolicy.enabled` is false, the MCP network policy isolates the pod and allows this UDP port. When `hub.networkPolicy.enabled` is true, the hub policy isolates the pod and allows only the file API and metrics ports, so it drops this UDP port. Direct connections then fail and the sidecar uses relayed paths, which are slower. Add your own NetworkPolicy that allows this UDP port if you need direct connections. The identity listener port is not in the Service. The sidecar runs as user 1001, not as the hub's user, so the hub has no write access to tailscaled. As defence in depth, add a tailnet ACL that lets other devices reach only port 443 of the hub's device. This source gives logins and tags.

1. Make a Secret with a Tailscale auth key. Use an ephemeral key. Never put the key in Git or in a values file:
   ```sh
   kubectl -n filedeck create secret generic tailscale-authkey --from-file=authkey=/path/to/keyfile
   ```
2. Set the values. You pick and pin the image: use one that starts tailscaled as the official image does. The image has no default.
   ```yaml
   hub:
     trustedProxies: 1
     allowedHosts: [files.example, files-tailnet.example.ts.net]
   auth:
     enabled: true
     tailscale:
       sidecar:
         enabled: true
         image: {repository: example/tailscale, tag: "1.0.0"}   # or a digest
         authKey: {secretName: tailscale-authkey}
         hostname: files-tailnet
   ```
3. Without `stateSecret`, tailscaled keeps its state in an `emptyDir`, so the device is new at each pod start: this is why the key should be ephemeral. To keep the device, make an empty Secret and name it in `stateSecret`. The chart then adds a ServiceAccount, a Role and a RoleBinding for that one Secret, and the service account token reaches only the tailscaled container.

The chart refuses to render with the sidecar on and sign-in off (`auth.tailscale needs auth.enabled`), without `authKey.secretName` (`auth.tailscale.sidecar needs authKey.secretName`) or without an image (`auth.tailscale.sidecar needs image.repository`, and a tag or a digest). With `headers` or `socket` set and no sidecar, `proxies` is needed (`auth.tailscale.headers or socket needs proxies`). It also refuses to render with the sidecar on and `hub.trustedProxies` below 1, and with a `listenPort` that is not a port or is the hub's port. A setup without the sidecar whose listed proxy is on loopback sets `auth.tailscale.listen` to an address such as `127.0.0.2:8081`.

**A public ingress next to it.** When the hub is also reached through a public ingress, the ingress is not a listed proxy and has no tailnet identity, and the sign-in page there shows no Tailscale button. The ingress needs the same hop count as the sidecar (`hub.trustedProxies` is one number for both paths). Use separate host names for the two paths, so that the session cookies stay apart, and list both in `hub.allowedHosts`. The cookie of a Tailscale session, used through the public ingress, gets 401.

**With the Kubernetes operator's ingress (the headers source).** Set `auth.tailscale.headers: true` and put the addresses of the operator's proxy pods in `auth.tailscale.proxies` (an address or a range that holds only those pods). The hub then reads the identity headers from them. This source gives logins only. A tag link does not work there, and a tagged device is refused. Link only logins. The ingress must be the only thing that can reach the hub from the listed addresses, so also set `hub.networkPolicy`.

**First steps.**

1. Sign in as an administrator, open "Accounts…" and link a login or a tag to an account (the editor has a "Tailscale" section). Keep a password or a key on at least one administrator.
2. Open the hub at the tailnet address of the device (for example `https://files-tailnet.example.ts.net`; the name comes from your tailnet, and `hub.allowedHosts` must list it), not the public one.
3. The sign-in page shows "Sign in with Tailscale as alice@github". Press the button. Nothing signs in until you do.
4. A refused sign-in shows "Sign-in failed". The audit log of the hub names the reason.

When tailscaled does not answer, the page shows "Tailscale is not answering, trying again", with "Sign out" and "Try now", and the password and key sign-in still work. If an administrator has only a link, see the recovery path in [First steps after turning sign-in on](#first-steps-after-turning-sign-in-on).

### Going back to v0.4.x

A hub of v0.4.x does not know sessions started with Tailscale: it would keep such a session as a plain session, without the check of the device on each request. So before you go back to v0.4.x, end every session: in "Accounts…", tab "Signed in", end each one, or, with the hub stopped, delete the rows of the `sessions` table in the auth database (`FILEDECK_AUTH_FILE`). Everyone then signs in again.

## Vault storage

> **Warning:** the vault volume holds a SQLite file shared briefly by two hub pods during a rollout. It must be block or local storage (ReadWriteOnce); never back it with NFS or SMB.
>
> During a rollout only one of the two pods writes the vault, and the new pod takes the role directly from the old one; see [Vault switchover](vault-switchover.md).

[Back to the README](../README.md)
