# Releasing FileDeck

1. Update `version` and `appVersion` in `k8s/Chart.yaml` and the versions in `package.json` and `package-lock.json`.
2. Merge the prepare pull request. Push `vX.Y.Z` on the merge commit or run the Release workflow for an existing tag.
3. Follow the Release workflow. It checks the tag against both chart versions, runs tests, and builds, scans and pushes the image.
4. The workflow verifies a staged OCI chart and creates the GitHub release with the chart archive.
5. The final step publishes `oci://ghcr.io/dynacomsolutions/charts/filedeck` at `X.Y.Z`.

By default, the publish job requires an anonymous pull from the chart package.
With `CHART_PULL_AUTH=token`, the retry verifies the job token only. Verify registry access with the Argo CD credential before enabling auto sync.

Release retries compare the image digest with its release record tag in GHCR. A legacy image without this record requires a new release version.

## Upgrade notes

Node access check ([docs/node-access.md](docs/node-access.md)): the hub now denies by default on agents that cannot confirm access. Upgrade the agents first, then the hub.
Until the Mac agent (`filedeckd`) and any agent with sign-in off are upgraded, accounts that do not act as root see "agent upgrade pending" for files, folders and jobs on those nodes.
Administrators with Act as root off keep the machine-wide views and the whole-node cleanup log, where the agent supports them. The hub now refuses `/metrics` of an agent for accounts that are not administrators.
The hub refuses node access on an unknown route until its agent is upgraded.
The hub never serves `/metrics` on the hub port. A hub without Helm and without `FILEDECK_HUB_METRICS_PORT` serves no `/metrics`.

### MCP server

The Helm chart now sets `hub.mcp.stateless: true` by default (stateless Streamable HTTP on `POST /mcp`). Existing stateful MCP clients that rely on `Mcp-Session-Id`, `GET /mcp` event streams, or `resources/subscribe` must set `hub.mcp.stateless: false` before upgrading.

### Desktop

Windows and macOS desktop builds show a FileDeck tray or menu bar entry while the local sharing daemon runs. Choose **Quit** from that menu to stop the daemon cleanly.

## Automatic deployment

Argo CD follows a stable semver range and uses the chart's `appVersion` as the image tag. Each stable release rolls the chart and image in one sync without a deployment pull request. This removes the git tag refresh that caused two rolls on 30 November 2026.

Set `vaultCheck.existingClaim: filedeck-vault` in the Dynacom deployment after the hub and its claim exist. The PreSync job mounts the claim read-only on the hub's node. Argo CD stops the sync if SQLite's `PRAGMA integrity_check` fails.

For bootstrap or recovery into an empty namespace, use `--set vaultCheck.enabled=false` or the equivalent Argo CD Helm value. Enable it after the hub and vault exist. The job deadline is 120 seconds per attempt. Argo CD can retry the sync five times.

After sync, verify that the hub and agents run the release image, the pods are Ready, and the hub answers `/readyz`.

## Rollback

In `.cluster`, set the FileDeck chart's `targetRevision` in `apps/values.yaml` to the exact previous OCI chart version. Restore the stable range when a fixed release is ready.
