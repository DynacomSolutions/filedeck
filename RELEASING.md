# Releasing Filedeck

A release publishes artefacts. It never rolls a deployment. This rule has been in force since the incident of 30 Nov 2026
(03:44 ICT): the release workflow moved the git tag `stable`, an Argo CD Application followed that tag with auto sync, and the hub and
the agents rolled with no plan, no vault check and no warm readiness check.

## What a release does

1. A pull request sets `version` and `appVersion` in `k8s/Chart.yaml` to the new version and merges to `main`.
2. Someone pushes the tag `vX.Y.Z` on that commit (or runs the `Release` workflow for an existing tag).
3. The `Release` workflow (`.github/workflows/release.yml`) runs the tests, builds the image, scans it, pushes
   `ghcr.io/<owner>/filedeck:X.Y.Z`, packages the chart and creates the GitHub release with `filedeck-X.Y.Z.tgz`.

The workflow does not move a `stable` tag, and it does not touch any cluster. The old `stable` tag stays at v0.8.4. Nothing may follow it.

## What a roll is

A roll is a change in the deployment repository, made by a pull request that a person reviews and merges at a time that fits the roll.
It is never a side effect of a release. In the Dynacom deployment (`DynacomSolutions/.cluster`) one pull request changes these together:

| File | Change |
|---|---|
| `apps/values.yaml`, `filedeck` Application, chart source | `targetRevision: vX.Y.Z` |
| `apps/filedeck/values.yaml` | `image.tag: "X.Y.Z"` |
| `infra/argocd-image-updater/values.yaml`, `filedeck` entry | `allowTags: 'regexp:^X\.Y\.Z$'` |

Chart and image are one version. The chart has one image for the hub and the agents, so one merge rolls both and no pod runs a chart
with the wrong image. The Image Updater pin stays on one exact version: an open `X.Y.Z` pattern would let a release write `image.tag` and roll
production again.

Before the roll pull request merges, plan it: check the vault, check that the new hub answers `/readyz` warm, and pick a quiet time.
Roll back with the same three changes and the previous version.

## Release and roll checklist

1. **Prepare PR** (FileDeck repo): bump `version` and `appVersion` in `k8s/Chart.yaml`, and `version` in `package.json` and `package-lock.json`; merge when CI is green.
2. **Tag & publish**: push tag `vX.Y.Z` on the prepare merge commit; follow the `Release` workflow to completion and record the published image digest (`ghcr.io/<owner>/filedeck:X.Y.Z@sha256:...`).
3. **Pre-roll vault check**: confirm vault integrity (`PRAGMA integrity_check` ok and expected row counts) before rolling the hub.
4. **Roll PR** (deployment repo): change `targetRevision`, `image.tag`, and `allowTags` together in one PR (or use `agents.<node>.image` to roll agents one node at a time).
5. **Argo CD tag-resolution guard** (lesson from 30 Nov v0.8.5): a tag `targetRevision` can sync once with the *old* chart before Argo CD refreshes the new git tag, causing all pods to roll twice. Hard-refresh the Argo CD `filedeck` app before merging the roll PR, or pin `targetRevision` to the release commit SHA.
6. **Post-roll proof**: verify every hub and agent pod runs the new image digest (and `/api/info` reports `version: "X.Y.Z"`), is `Ready` with `0` restarts, `/readyz` answers `200`, vault counts are unchanged, and no alert fires.

## Rules

- Never point an Argo CD `targetRevision` (or any deployment) at a branch or at a tag that moves.
- Never add a step to a release workflow that changes a deployment, or a moving tag that a deployment follows.
- Other installations choose their own version in the same way: pin the chart archive or the `vX.Y.Z` tag and the image tag together.
