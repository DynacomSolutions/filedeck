# Releasing FileDeck

1. Update `version` and `appVersion` in `k8s/Chart.yaml` and the versions in `package.json` and `package-lock.json`.
2. Merge the prepare pull request. Push `vX.Y.Z` on the merge commit or run the Release workflow for an existing tag.
3. Follow the Release workflow. It checks the tag against both chart versions, runs tests, and builds, scans and pushes the image.
4. After the image push, the workflow pushes `oci://ghcr.io/dynacomsolutions/charts/filedeck` at `X.Y.Z`. The GitHub release also includes the chart archive.

By default, the publish job requires an anonymous chart pull.
Set the repository variable `CHART_PULL_AUTH=token` to allow a retry with `GITHUB_TOKEN` after an anonymous access error.

## Automatic deployment

Argo CD follows a stable semver range and uses the chart's `appVersion` as the image tag. Each stable release rolls the chart and image in one sync without a deployment pull request. This removes the git tag refresh that caused two rolls on 30 November 2026.

Set `vaultCheck.existingClaim: filedeck-vault` in the Dynacom deployment after the hub and its claim exist. The PreSync job mounts the claim read-only on the hub's node. Argo CD stops the sync if SQLite's `PRAGMA integrity_check` fails.

After sync, verify that the hub and agents run the release image, the pods are Ready, and the hub answers `/readyz`.

## Rollback

In `.cluster`, set the FileDeck chart's `targetRevision` in `apps/values.yaml` to the exact previous OCI chart version. Restore the stable range when a fixed release is ready.
