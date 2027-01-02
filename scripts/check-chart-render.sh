#!/usr/bin/env bash
# Render checks for the FileDeck chart. Pass a baseline chart path to compare SQLite manifests.
set -euo pipefail
cd "$(dirname "$0")/.."

# index_path reads all input: an early awk exit would make helm die of SIGPIPE under pipefail
index_path() { awk '/- name: index$/ {f=1; next} f && /mountPath:/ {f=0} f && /path:/ {if (!done) print $2; done=1}'; }

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
defaults=$(helm template t k8s)
if [[ $# -gt 0 ]]; then
  compare_manifests() {
    helm template t "$1" "${@:2}" > "$work/main.yaml"
    helm template t k8s "${@:2}" > "$work/chart.yaml"
    diff -u "$work/main.yaml" "$work/chart.yaml"
  }
  compare_manifests "$1"
  # Exercise the production SQLite placement and MCP listener with public test values.
  compare_manifests "$1" --namespace dynacom --set-string 'hub.nodeSelector.kubernetes\.io/hostname=hq0' \
    --set hub.mcp.enabled=true --set hub.mcp.tls.secretName=mcp-tls \
    --set vaultCheck.existingClaim=filedeck-vault
  echo "Default and production fixture manifests match the baseline"
  if [[ $# -eq 2 ]]; then
    compare_manifests "$1" --namespace dynacom -f "$2"
    echo "Production values manifest matches the baseline"
  fi
fi
default=$(printf '%s\n' "$defaults" | index_path)
test "$default" = "/var/lib/filedeck" || { echo "default index hostPath is $default"; exit 1; }

# Check default SQLite storage, single-replica Postgres, and Postgres with two replicas.
postgres=(--set hub.store.type=postgres
  --set hub.store.postgres.urlSecret.name=runtime-login --set hub.store.postgres.urlSecret.key=url
  --set hub.store.postgres.caSecret.name=pooler-ca --set hub.store.postgres.caSecret.key=ca)
check_hub_store() {
  python3 -c '
import sys, yaml
mode, count = sys.argv[1], int(sys.argv[2])
docs = [d for d in yaml.safe_load_all(sys.stdin) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "filedeck-hub")
spec = dep["spec"]
pod = spec["template"]["spec"]
container = pod["containers"][0]
env = {e["name"]: e.get("value") for e in container["env"]}
volumes = {v["name"]: v for v in pod["volumes"]}
mounts = {m["name"]: m for m in container["volumeMounts"]}
pvcs = [d for d in docs if d["kind"] == "PersistentVolumeClaim"]
pdbs = [d["spec"] for d in docs if d["kind"] == "PodDisruptionBudget"]
policy = next((d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "filedeck-hub"), None)
assert spec["replicas"] == count
assert pod["terminationGracePeriodSeconds"] == 120
for probe, path in [("readinessProbe", "/readyz"), ("livenessProbe", "/healthz"), ("startupProbe", "/healthz")]:
    assert container[probe]["httpGet"] == {"path": path, "port": "http"}
assert all("hostPath" not in v for v in volumes.values())
if mode == "sqlite":
    assert "FILEDECK_HUB_STORE" not in env
    assert "FILEDECK_VAULT_PEER_URL" in env and "FILEDECK_VAULT_FILE" in env
    assert len(pvcs) == 1 and volumes["vault"]["persistentVolumeClaim"]["claimName"] == pvcs[0]["metadata"]["name"]
    assert mounts["vault"]["mountPath"] == "/var/lib/filedeck-vault"
    assert "preStop" in container["lifecycle"]
    assert "podAffinity" in pod["affinity"] and not pdbs
    assert policy is not None
else:
    assert not pvcs and "vault" not in mounts and "vault" not in volumes
    assert not any("persistentVolumeClaim" in v for v in volumes.values())
    assert not any(d["kind"] == "Job" and d["metadata"]["name"] == "filedeck-vault-check" for d in docs)
    assert "podAffinity" not in pod.get("affinity", {})
    assert "FILEDECK_VAULT_PEER_URL" not in env and "FILEDECK_VAULT_FILE" not in env
    assert env["FILEDECK_HUB_STORE"] == "postgres"
    assert env["FILEDECK_POSTGRES_URL_FILE"] == "/var/run/filedeck/postgres/url"
    assert env["FILEDECK_POSTGRES_CA_FILE"] == "/var/run/filedeck/postgres/ca.crt"
    assert mounts["postgres"] == {"name": "postgres", "mountPath": "/var/run/filedeck/postgres", "readOnly": True}
    assert volumes["postgres"]["projected"]["sources"] == [
        {"secret": {"name": "runtime-login", "items": [{"key": "url", "path": "url"}]}},
        {"secret": {"name": "pooler-ca", "items": [{"key": "ca", "path": "ca.crt"}]}},
    ]
    if count == 1:
        assert "lifecycle" not in container
        assert "FILEDECK_HUB_HA_DRAIN" not in env
        assert not pdbs and "topologySpreadConstraints" not in pod
        assert policy is not None
    else:
        assert env["FILEDECK_HUB_HA_DRAIN"] == "1"
        selector = spec["selector"]
        required = "requiredDuringSchedulingIgnoredDuringExecution"
        hostname = "kubernetes.io/hostname"
        assert pod["affinity"]["nodeAffinity"][required]["nodeSelectorTerms"] == [
            {"matchExpressions": [{"key": hostname, "operator": "In", "values": ["hq", "hq0", "hq1"]}]}
        ]
        assert pod["affinity"]["podAntiAffinity"][required] == [{"labelSelector": selector, "topologyKey": hostname}]
        spread, = pod["topologySpreadConstraints"]
        assert spread["labelSelector"] == selector and spread["topologyKey"] == hostname
        assert spread["matchLabelKeys"] == ["pod-template-hash"]
        assert spread["maxSkew"] == 1 and spread["whenUnsatisfiable"] == "DoNotSchedule"
        assert pdbs == [{"minAvailable": 1, "unhealthyPodEvictionPolicy": "AlwaysAllow", "selector": selector}]
        assert spec["strategy"] == {"type": "RollingUpdate", "rollingUpdate": {"maxSurge": 1, "maxUnavailable": 0}}
        assert policy["spec"]["podSelector"] == selector
        metrics, = [rule for rule in policy["spec"]["ingress"] if rule["ports"][0]["port"] == "metrics"]
        assert all("namespaceSelector" in peer for peer in metrics["from"])
' "$@"
}
printf '%s\n' "$defaults" | check_hub_store sqlite 1
helm template t k8s --set vault.persistence.protectFromPruning=true -s templates/vault-pvc.yaml |
  awk '/argocd\.argoproj\.io\/sync-options: Prune=false,Delete=false$/ {found=1} END {exit !found}'
expect_hub_error() {
  local expected=$1 chart_path=$2 output
  shift 2
  if output=$(helm template t "$chart_path" "$@" 2>&1) || [[ "$output" != *"$expected"* ]]; then
    printf 'Expected chart error: %s\n%s\n' "$expected" "$output" >&2
    exit 1
  fi
}
expect_hub_error 'hub.replicas >= 2 requires hub.store.type=postgres' k8s --set hub.replicas=2
for bad in typo 0 -1 1.5 true 2147483648; do
  expect_hub_error 'hub.replicas must be a positive integer' k8s --set "hub.replicas=$bad"
done

gate_error='Postgres mode is disabled until the server supports it.'
old_override=hub.store.postgres.allowUnsupportedImageForRenderTests
# A chart appVersion (0.14.0) below the Postgres minimum (0.14.1) is rejected.
old_chart="$work/old-chart"
cp -R k8s "$old_chart"
sed 's/^version:.*/version: 0.14.0/; s/^appVersion:.*/appVersion: "0.14.0"/' \
  k8s/Chart.yaml > "$old_chart/Chart.yaml"
expect_hub_error 'Postgres mode requires both chart appVersion and image tag to be stable versions >= 0.14.1' "$old_chart" "${postgres[@]}"
expect_hub_error 'Postgres mode requires both chart appVersion and image tag to be stable versions >= 0.14.1' "$old_chart" "${postgres[@]}" \
  --set hub.replicas=2 --set image.tag=0.14.0 --set "$old_override=true"
expect_hub_error 'Postgres mode requires both chart appVersion and image tag to be stable versions >= 0.14.1' k8s "${postgres[@]}" \
  --set hub.replicas=2 --set image.tag=0.14.0 --set "$old_override=true"

# Check the disabled gate still fails closed if toggled off, then use a 0.14.1 chart copy for HA tests.
future_chart="$work/future-chart"
cp -R k8s "$future_chart"
sed 's/^version:.*/version: 0.14.1/; s/^appVersion:.*/appVersion: "0.14.1"/' \
  k8s/Chart.yaml > "$future_chart/Chart.yaml"
sed 's/\$postgresServerSupported := true/\$postgresServerSupported := false/' \
  k8s/templates/_helpers.tpl > "$future_chart/templates/_helpers.tpl"
expect_hub_error "$gate_error" "$future_chart" "${postgres[@]}" --set image.tag=
expect_hub_error "$gate_error" "$future_chart" "${postgres[@]}" --set image.tag= --set "$old_override=true"
cp k8s/templates/_helpers.tpl "$future_chart/templates/_helpers.tpl"

helm template t "$future_chart" "${postgres[@]}" | check_hub_store postgres 1
helm template t "$future_chart" "${postgres[@]}" --set hub.replicas=2 --set hub.networkPolicy.enabled=true \
  --set agentToken.secretName=tok \
  --set-string metrics.scrapeFrom.namespaceSelector.matchLabels.role=collector \
  --set vaultCheck.existingClaim=filedeck-vault | check_hub_store postgres 2
expect_hub_error 'Postgres requires a name and key' "$future_chart" --set hub.store.type=postgres
expect_hub_error 'Postgres requires a name and key' "$future_chart" "${postgres[@]}" --set hub.store.postgres.caSecret.key=
expect_hub_error 'not both' "$future_chart" "${postgres[@]}" \
  --set hub.store.postgres.caConfigMap.name=postgres-ca --set hub.store.postgres.caConfigMap.key=ca.crt
helm template t "$future_chart" --set hub.store.type=postgres \
  --set hub.store.postgres.urlSecret.name=runtime-login --set hub.store.postgres.urlSecret.key=uri \
  --set hub.store.postgres.caConfigMap.name=postgres-ca --set hub.store.postgres.caConfigMap.key=ca.crt \
  -s templates/hub.yaml | python3 -c '
import sys, yaml
dep = next(d for d in yaml.safe_load_all(sys.stdin) if d and d["kind"] == "Deployment")
vols = {v["name"]: v for v in dep["spec"]["template"]["spec"]["volumes"]}
assert vols["postgres"]["projected"]["sources"] == [
    {"secret": {"name": "runtime-login", "items": [{"key": "uri", "path": "url"}]}},
    {"configMap": {"name": "postgres-ca", "items": [{"key": "ca.crt", "path": "ca.crt"}]}},
]
'
for tag in 0.13.0 0.14.0 latest 0.14.1-rc.1; do
  expect_hub_error 'Postgres mode requires both chart appVersion and image tag' "$future_chart" "${postgres[@]}" \
    --set "image.tag=$tag" --set "$old_override=true"
done
expect_hub_error 'Postgres mode requires a versioned image tag' "$future_chart" "${postgres[@]}" --set image.digest=sha256:deadbeef
expect_hub_error 'at least 3 distinct hostnames' "$future_chart" "${postgres[@]}" --set hub.replicas=2 --set 'hub.homeNodes={hq,hq,hq}'
expect_hub_error 'at least 4 distinct hostnames' "$future_chart" "${postgres[@]}" --set hub.replicas=3
expect_hub_error 'hub.homeNodes must be a list of hostnames' "$future_chart" "${postgres[@]}" --set hub.replicas=2 --set hub.homeNodes=hq
expect_hub_error 'hub.homeNodes must contain valid' "$future_chart" "${postgres[@]}" --set hub.replicas=2 --set 'hub.homeNodes={hq,hq0,invalid host}'
expect_hub_error 'Clear hub.nodeSelector and required hub node affinity' "$future_chart" "${postgres[@]}" --set hub.replicas=2 \
  --set-string 'hub.nodeSelector.kubernetes\.io/hostname=hq0'
expect_hub_error 'Clear hub.nodeSelector and required hub node affinity' "$future_chart" "${postgres[@]}" --set hub.replicas=2 \
  --set-json 'hub.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution={"nodeSelectorTerms":[{"matchExpressions":[{"key":"kubernetes.io/hostname","operator":"In","values":["hq0"]}]}]}'
affinity_key=hub.affinity.podAffinity.requiredDuringSchedulingIgnoredDuringExecution
hostname_key=kubernetes.io/hostname
for selector in \
  '{"matchLabels":{"app.kubernetes.io/name":"filedeck","app.kubernetes.io/component":"hub","app.kubernetes.io/instance":"other"}}' \
  '{"matchLabels":{"app.kubernetes.io/name":"filedeck","app.kubernetes.io/component":"hub"}}' \
  '{"matchLabels":{"app.kubernetes.io/instance":"other"}}' \
  '{"matchExpressions":[{"key":"app.kubernetes.io/component","operator":"In","values":["hub"]}]}' \
  '{"matchExpressions":[{"key":"app.kubernetes.io/component","operator":"NotIn","values":["agent"]}]}' \
  '{"matchExpressions":[{"key":"app.kubernetes.io/component","operator":"Exists"}]}' \
  '{}'; do
  expect_hub_error 'required hub pod affinity must exclude hub pods' "$future_chart" "${postgres[@]}" --set hub.replicas=2 \
    --set-json "$affinity_key=[{\"topologyKey\":\"$hostname_key\",\"labelSelector\":$selector}]"
done
# Required affinity to other workloads and preferred affinity to hubs still render.
for selector in \
  '{"matchLabels":{"app.kubernetes.io/name":"unrelated","app.kubernetes.io/component":"hub"}}' \
  '{"matchLabels":{"app.kubernetes.io/component":"agent"}}' \
  '{"matchExpressions":[{"key":"app.kubernetes.io/component","operator":"In","values":["agent"]}]}' \
  '{"matchExpressions":[{"key":"app.kubernetes.io/component","operator":"NotIn","values":["hub"]}]}' \
  '{"matchExpressions":[{"key":"app.kubernetes.io/component","operator":"DoesNotExist"}]}'; do
  helm template t "$future_chart" "${postgres[@]}" --set hub.replicas=2 \
    --set-json "$affinity_key=[{\"topologyKey\":\"$hostname_key\",\"labelSelector\":$selector}]" \
    --set-json 'hub.affinity.podAffinity.preferredDuringSchedulingIgnoredDuringExecution=[{"weight":1,"podAffinityTerm":{"topologyKey":"kubernetes.io/hostname","labelSelector":{"matchLabels":{"app.kubernetes.io/component":"hub"}}}}]' \
    > /dev/null
done
hub_term='{"topologyKey":"kubernetes.io/hostname","labelSelector":{"matchLabels":{"app.kubernetes.io/component":"hub"}}'
for scope in \
  '"namespaces":["other"]' \
  '"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"other"}}' \
  '"namespaceSelector":{"matchExpressions":[{"key":"kubernetes.io/metadata.name","operator":"In","values":["other","another"]}]}'; do
  helm template t "$future_chart" "${postgres[@]}" --set hub.replicas=2 --namespace default \
    --set-json "$affinity_key=[$hub_term,$scope}]" > /dev/null
done
for scope in \
  '"namespaces":["default","other"],"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"other"}}' \
  '"namespaces":["other"],"namespaceSelector":{}' \
  '"namespaceSelector":{"matchLabels":{"team":"other"}}' \
  '"namespaceSelector":{"matchExpressions":[{"key":"kubernetes.io/metadata.name","operator":"In","values":["default","other"]}]}'; do
  expect_hub_error 'required hub pod affinity must exclude hub pods' "$future_chart" "${postgres[@]}" --set hub.replicas=2 \
    --namespace default --set-json "$affinity_key=[$hub_term,$scope}]"
done
expect_hub_error 'vault.persistence.enabled must be false or unset' "$future_chart" "${postgres[@]}" \
  --set hub.replicas=2 --set vault.persistence.enabled=true
expect_hub_error 'auth.tailscale.sidecar.enabled must be false' "$future_chart" "${postgres[@]}" \
  --set hub.replicas=2 --set auth.enabled=true --set agentToken.secretName=agent-tok --set hub.trustedProxies=1 \
  --set auth.tailscale.sidecar.enabled=true --set auth.tailscale.sidecar.authKey.secretName=ts-key \
  --set auth.tailscale.sidecar.image.repository=ts --set auth.tailscale.sidecar.image.tag=v1

# Keep at least 20 seconds of grace after preStop and the HA process limit.
helm template t "$future_chart" "${postgres[@]}" --set hub.replicas=2 -s templates/hub.yaml | python3 -c '
from pathlib import Path
import re
import sys, yaml

hub = next(d for d in yaml.safe_load_all(sys.stdin) if d and d["kind"] == "Deployment")
pod = hub["spec"]["template"]["spec"]
command = pod["containers"][0]["lifecycle"]["preStop"]["exec"]["command"]
assert command[0] == "sleep" and len(command) == 2, command
main = Path("server/src/main.ts").read_text()
hard_ms = int(re.search(r"hardMs: ([0-9_]+)", main)[1])
pre_stop_ms = int(command[1]) * 1000
assert pre_stop_ms + hard_ms <= 100_000, (pre_stop_ms, hard_ms)
assert pod["terminationGracePeriodSeconds"] * 1000 - pre_stop_ms - hard_ms >= 20_000
'

# Translate the Helm resources with the same Envoy Gateway version that runs at the edge.
# The Gateway fixture supplies the parent of the route for the offline translation.
gateway_resources() {
  cat <<'YAML'
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: envoy
spec:
  controllerName: gateway.envoyproxy.io/gatewayclass-controller
---
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: edge
  namespace: envoy-gateway-system
spec:
  gatewayClassName: envoy
  listeners:
  - name: http
    protocol: HTTP
    port: 80
---
YAML
  helm template t "$future_chart" "${postgres[@]}" --namespace envoy-gateway-system --set hub.replicas=2 \
    --set mapping.enabled=true --set mapping.host=files.example.org \
    -s templates/httproute.yaml -s templates/hub.yaml
}

check_gateway() {
  python3 -c '
import sys, yaml

configs = yaml.safe_load(sys.stdin)["xds"]["envoy-gateway-system/edge"]["configs"]
routes = next(c["dynamicRouteConfigs"] for c in configs if c["@type"].endswith(".RoutesConfigDump"))
route, = [
    route["route"]
    for entry in routes
    for host in entry["routeConfig"]["virtualHosts"]
    if "files.example.org" in host["domains"]
    for route in host["routes"]
]
cookie, = [rule["cookie"] for rule in route["hashPolicy"] if "cookie" in rule]
assert cookie["name"].startswith("__Host-"), cookie
assert cookie["ttl"] == "86400s", cookie
attributes = {attribute["name"].lower(): attribute.get("value", "") for attribute in cookie.get("attributes", [])}
assert "secure" in attributes and attributes["secure"] == "", "Envoy cookie must carry the bare Secure attribute"
# Envoy supports a dedicated path field as well as an attribute.
paths = [path for path in (cookie.get("path"), attributes.get("path")) if path is not None]
assert paths == ["/"], "Envoy cookie path must be /"
assert attributes.get("samesite") == "Lax", "Envoy cookie must carry SameSite=Lax"
assert "domain" not in cookie and "domain" not in attributes, "Envoy cookie must omit Domain"
clusters = next(c["dynamicActiveClusters"] for c in configs if c["@type"].endswith(".ClustersConfigDump"))
backend = next(entry["cluster"] for entry in clusters if entry["cluster"]["name"] == route["cluster"])
assert backend["commonLbConfig"]["healthyPanicThreshold"].get("value", 0) == 0, backend
health_check, = backend["healthChecks"]
assert health_check["httpHealthCheck"]["path"] == "/readyz", health_check
'
}

resources=$(gateway_resources)
translate=(egctl x translate --add-missing-resources --to xds -o yaml -f /dev/stdin)
xds=$("${translate[@]}" <<<"$resources")
check_gateway <<<"$xds"

# Prove each bad attribute fails after Gateway translates the mutated policy.
reject_gateway_cookie() {
  local scenario=$1 expected=$2 mutated=$3 xds failure
  xds=$("${translate[@]}" <<<"$mutated")
  if failure=$(check_gateway <<<"$xds" 2>&1); then
    printf 'Gateway cookie check accepted %s\n' "$scenario" >&2
    exit 1
  fi
  if [[ "$failure" != *"$expected"* ]]; then
    printf '%s\n' "$failure" >&2
    exit 1
  fi
}

secure_error='Envoy cookie must carry the bare Secure attribute'
reject_gateway_cookie 'missing Secure' "$secure_error" "$(sed '/^[[:space:]]*Secure: ""$/d' <<<"$resources")"
reject_gateway_cookie 'valued Secure' "$secure_error" "$(sed 's/Secure: ""$/Secure: "true"/' <<<"$resources")"
reject_gateway_cookie 'wrong Path' 'Envoy cookie path must be /' "$(sed 's|Path: "/"$|Path: "/files"|' <<<"$resources")"
reject_gateway_cookie 'wrong SameSite' 'Envoy cookie must carry SameSite=Lax' "$(sed 's/SameSite: Lax$/SameSite: Strict/' <<<"$resources")"
reject_gateway_cookie 'a Domain attribute' 'Envoy cookie must omit Domain' \
  "$(sed 's/\([[:space:]]*\)SameSite: Lax$/\1SameSite: Lax\n\1Domain: files.example.org/' <<<"$resources")"

echo "HA affinity cookie, five mutation checks, and drain budget passed"

# The vault check runs only for an existing claim and follows the hub's node and image.
vault_render=(helm template t k8s --namespace dynacom)
vault_existing=(--set vaultCheck.existingClaim=filedeck-vault)
vault_app_version=$(helm show chart k8s | awk '$1 == "appVersion:" { gsub(/"/, "", $2); print $2 }')
vault_override=0.10.1
if [[ "$vault_app_version" == "$vault_override" ]]; then
  vault_override=0.10.2
fi
for tag in "$vault_app_version" "$vault_override"; do
  image_override=()
  if [[ "$tag" != "$vault_app_version" ]]; then
    image_override=(--set image.tag="$tag")
  fi
  "${vault_render[@]}" "${vault_existing[@]}" "${image_override[@]}" | python3 -c '
import sys, yaml
docs = [d for d in yaml.safe_load_all(sys.stdin) if d]
job = next(d for d in docs if d["kind"] == "Job" and d["metadata"]["name"] == "filedeck-vault-check")
hub = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "filedeck-hub")
annotations = job["metadata"]["annotations"]
assert annotations["argocd.argoproj.io/hook"] == "PreSync"
assert annotations["argocd.argoproj.io/hook-delete-policy"] == "BeforeHookCreation,HookSucceeded"
assert job["metadata"]["namespace"] == "dynacom"
assert job["spec"]["backoffLimit"] == 0
assert job["spec"]["activeDeadlineSeconds"] == 120
pod = job["spec"]["template"]["spec"]
term, = pod["affinity"]["podAffinity"]["requiredDuringSchedulingIgnoredDuringExecution"]
assert term["topologyKey"] == "kubernetes.io/hostname"
assert term["labelSelector"] == hub["spec"]["selector"]
claim = next(d["metadata"]["name"] for d in docs if d["kind"] == "PersistentVolumeClaim")
assert pod["volumes"][0]["persistentVolumeClaim"] == {"claimName": claim, "readOnly": True}
container, = pod["containers"]
assert container["volumeMounts"][0]["readOnly"] is True
assert container["command"] == ["node", "--experimental-sqlite", "-e"]
assert "PRAGMA integrity_check" in container["args"][0]
assert "name = \x27entries\x27" in container["args"][0]
assert "statSync(path).size === 0" in container["args"][0]
assert container["image"] == hub["spec"]["template"]["spec"]["containers"][0]["image"]
assert container["image"] == f"ghcr.io/dynacomsolutions/filedeck:{sys.argv[1]}"
' "$tag"
done

# A valid SQLite database still needs the Filedeck vault schema.
"${vault_render[@]}" "${vault_existing[@]}" -s templates/vault-check-job.yaml | python3 -c '
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import yaml

container, = yaml.safe_load(sys.stdin)["spec"]["template"]["spec"]["containers"]
with tempfile.TemporaryDirectory() as work:
    vault = Path(work) / "vault.sqlite"
    script = container["args"][0].replace(
        json.dumps("/var/lib/filedeck-vault/vault.sqlite"), json.dumps(str(vault))
    )
    command = [*container["command"], script]
    with sqlite3.connect(vault) as db:
        db.execute("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)")
        result = subprocess.run(command, capture_output=True, text=True)
        assert result.returncode != 0 and "Error: Vault entries table is missing" in result.stderr, result
        db.execute("CREATE TABLE entries (id INTEGER PRIMARY KEY)")
        result = subprocess.run(command, capture_output=True, text=True)
        assert result.returncode == 0 and "Vault integrity check: ok" in result.stdout, result
'

for scenario in new-install check-disabled memory-only; do
  case "$scenario" in
    new-install) args=() ;;
    check-disabled) args=("${vault_existing[@]}" --set vaultCheck.enabled=false) ;;
    memory-only) args=("${vault_existing[@]}" --set vault.keySecret=) ;;
  esac
  rendered=$("${vault_render[@]}" "${args[@]}")
  if [[ "$rendered" == *"name: filedeck-vault-check"* ]]; then
    echo "vault check rendered for $scenario" >&2
    exit 1
  fi
done

# Each top-level version must match the release, even when annotations match.
python3 - <<'PY'
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import yaml

workflow = yaml.safe_load(Path(".github/workflows/release.yml").read_text())
steps = workflow["jobs"]["verify"]["steps"]
package = next(step["run"] for step in steps if step.get("name") == "Package and validate chart")
with tempfile.TemporaryDirectory() as work:
    chart = Path(work) / "k8s"
    shutil.copytree("k8s", chart)
    env = os.environ | {"RUNNER_TEMP": work, "FILEDECK_RELEASE_VERSION": "0.10.1"}
    for version, app_version in [("0.10.1", "0.10.0"), ("0.10.0", "0.10.1")]:
        (chart / "Chart.yaml").write_text(f"""
apiVersion: v2
name: filedeck
version: {version}
appVersion: "{app_version}"
annotations:
  appVersion: "0.10.1"
""")
        result = subprocess.run(["bash", "-c", package], cwd=work, env=env, capture_output=True, text=True)
        expected = f"Found version {version} and appVersion {app_version}"
        assert result.returncode == 1 and expected in result.stderr, result.stdout + result.stderr
PY

node=$(helm template t k8s --set 'nodes[0].name=a' --set 'nodes[0].indexHostPath=/home/filedeck' | index_path)
test "$node" = "/home/filedeck" || { echo "node index hostPath is $node"; exit 1; }

chart=$(helm template t k8s --set agent.indexHostPath=/data/fd | index_path)
test "$chart" = "/data/fd" || { echo "chart-wide index hostPath is $chart"; exit 1; }

tol_node=(--set 'nodes[0].name=a' --set 'nodes[0].nodeName=hq')
test "$(helm template t k8s "${tol_node[@]}" | grep -c 'tolerations:' || true)" = 0 || { echo "default agent renders tolerations" >&2; exit 1; }
pernode=$(helm template t k8s "${tol_node[@]}" -s templates/agents.yaml \
  --set 'nodes[0].tolerations[0].key=dynacom.dev/reserved' --set 'nodes[0].tolerations[0].operator=Equal' \
  --set 'nodes[0].tolerations[0].value=hq' --set 'nodes[0].tolerations[0].effect=NoSchedule')
printf '%s\n' "$pernode" | python3 -c '
import sys, yaml
d = next(d for d in yaml.safe_load_all(sys.stdin) if d and d.get("kind") == "Deployment")
assert d["spec"]["template"]["spec"]["tolerations"] == [{"key": "dynacom.dev/reserved", "operator": "Equal", "value": "hq", "effect": "NoSchedule"}]
'
global=$(helm template t k8s "${tol_node[@]}" --set 'agent.tolerations[0].key=x' --set 'agent.tolerations[0].operator=Exists' --set 'nodes[0].tolerations=null')
test "$(printf '%s\n' "$global" | grep -c 'key: x')" = 0 || { echo "node tolerations must replace the global list" >&2; exit 1; }
managedtol=$(helm template t k8s --set managedNodes.enabled=true --set 'agent.tolerations[0].key=x' --set 'agent.tolerations[0].operator=Exists')
case "$managedtol" in *"key: x"*) ;; *) echo "managed agent must render agent.tolerations" >&2; exit 1 ;; esac

# S01: hub NetworkPolicy is enabled by default, supports duFrom, and refuses disabled policy without auth.enabled
default_hub_np=$(helm template t k8s -s templates/hub-networkpolicy.yaml)
grep -q 'kind: NetworkPolicy' <<<"$default_hub_np"
if helm template t k8s -s templates/hub-networkpolicy.yaml --set hub.networkPolicy.enabled=false >/dev/null 2>&1; then
  echo "hub.networkPolicy.enabled=false must fail when auth.enabled=false" >&2; exit 1
fi
helm template t k8s --set hub.networkPolicy.enabled=false --set auth.enabled=true --set agentToken.secretName=tok >/dev/null
du_np=$(helm template t k8s -s templates/hub-networkpolicy.yaml --set-string 'hub.networkPolicy.duFrom[0].podSelector.matchLabels.role=du-caller')
printf '%s\n' "$du_np" | awk '/role: du-caller/{f=1} END {exit !f}'

# S05: metrics.scrapeFrom requires an agent token so the agent file API is not exposed to the scraper namespace
if helm template t k8s -s templates/networkpolicy.yaml --set-string metrics.scrapeFrom.namespaceSelector.matchLabels.role=collector >/dev/null 2>&1; then
  echo "metrics.scrapeFrom without agentToken must fail" >&2; exit 1
fi
helm template t k8s -s templates/networkpolicy.yaml --set-string metrics.scrapeFrom.namespaceSelector.matchLabels.role=collector --set agentToken.secretName=tok >/dev/null

policy=(helm template t k8s -s templates/hub-networkpolicy.yaml --set hub.networkPolicy.enabled=true)
# The hub pods of a rollout always reach each other's metrics port (vault writer hand-over, docs/vault-switchover.md); nothing else without a peer or scraper.
closed=$("${policy[@]}")
test "$(printf '%s\n' "$closed" | awk '/- from:/{n++} END {print n+0}')" = 1
printf '%s\n' "$closed" | awk '/- podSelector:/{p=1} /app.kubernetes.io\/component: hub/{h=1} /- port: metrics/{m=1} END {exit !(p && h && m)}'
scraped=$("${policy[@]}" --set agentToken.secretName=tok --set-string metrics.scrapeFrom.namespaceSelector.matchLabels.role=collector)
test "$(printf '%s\n' "$scraped" | awk '/- port:/{print $3}')" = $'metrics\nmetrics'
printf '%s\n' "$scraped" | awk '/role: collector/{found=1} END {exit !found}'
both=$("${policy[@]}" --set agentToken.secretName=tok --set-string metrics.scrapeFrom.namespaceSelector.matchLabels.role=collector \
  --set-string 'hub.networkPolicy.from[0].podSelector.matchLabels.role=proxy')
test "$(printf '%s\n' "$both" | awk '/- from:/{n++} END {print n+0}')" = 3

test "$(printf '%s\n' "$both" | awk '
  /- from:/ { peer="" }
  /role: collector/ { peer="collector" }
  /role: proxy/ { peer="proxy" }
  /app.kubernetes.io\/component: hub/ { peer="hub" }
  /- port:/ { print peer, $3 }
')" = $'proxy http\nhub metrics\ncollector metrics'

hub=$(helm template t k8s -s templates/hub.yaml --set 'groups.local[0].name=Data' --set 'groups.local[0].paths[0]=/data')
test "$(printf '%s\n' "$hub" | awk '/name: FILEDECK_GROUPS_FILE/{getline; print $2}')" = /etc/filedeck/groups/rules.json
printf '%s\n' "$hub" | awk '/checksum\/storage-groups:/{checksum=1} /mountPath: \/etc\/filedeck\/groups/{mount=1} END {exit !(checksum && mount)}'

# vault writer switch: readiness is the warm check, and the peer address is the pod IP on the metrics port
printf '%s\n' "$hub" | awk '/path: \/readyz/{r=1} /name: FILEDECK_VAULT_PEER_URL/{getline; if ($2 == "http://$(POD_IP):9091") p=1} /fieldPath: status.podIP/{i=1} END {exit !(r && p && i)}'

# the fill of the group sizes: on by default, off by agent.groups.fill (a bool or a string), nothing else
groups_agent=(helm template t k8s -s templates/agents.yaml --set 'groups.local[0].name=Data' --set 'groups.local[0].paths[0]=/data')
fill() { awk '/name: FILEDECK_GROUPS_FILL$/{getline; print $2}' | sort -u; }
test "$("${groups_agent[@]}" | fill)" = '"on"'
test "$("${groups_agent[@]}" --set agent.groups.fill=false | fill)" = '"off"'
test "$("${groups_agent[@]}" --set-string agent.groups.fill=off | fill)" = '"off"'
if "${groups_agent[@]}" --set agent.groups.fill=maybe >/dev/null 2>&1; then echo "chart accepted agent.groups.fill=maybe" >&2; exit 1; fi
test -z "$(helm template t k8s -s templates/agents.yaml | fill)"

# hub probes: readiness is the warm check, liveness stays on the real listener with generous limits, and the grace period is only the kill ceiling
probe() { awk -v kind="$1" '$0 ~ kind "Probe:" {on=1; next} on && /path:/ {print; exit}' | grep -q "$2"; }
printf '%s\n' "$hub" | probe readiness 'path: /readyz'
printf '%s\n' "$hub" | probe liveness 'path: /healthz'
printf '%s\n' "$hub" | awk '/livenessProbe:/{l=1} l && /timeoutSeconds: 5/{t=1} l && /failureThreshold: 6/{f=1} /resources:/{l=0} END {exit !(t && f)}'
printf '%s\n' "$hub" | awk '/terminationGracePeriodSeconds: 120/{found=1} END {exit !found}'

# object stores: off by default (no sources env, no source volume); an entry becomes a source of type objectstore with its Secret mounted
# read-only into the hub only; a bad entry fails the render
test "$(printf '%s\n' "$hub" | grep -c 'FILEDECK_SOURCES\|/var/run/filedeck/sources' || true)" = 0 || { echo "default hub renders sources" >&2; exit 1; }
stores=$(helm template t k8s -s templates/hub.yaml --set 'objectStores[0].name=hoarddb' --set 'objectStores[0].endpoint=http://hoarddb-objectstore.hoarddb.svc.cluster.local:8080' \
  --set 'objectStores[0].region=auto' --set 'objectStores[0].existingSecret=filedeck-s3')
printf '%s\n' "$stores" | python3 -c '
import json, sys, yaml
d = next(d for d in yaml.safe_load_all(sys.stdin) if d and d.get("kind") == "Deployment")
spec = d["spec"]["template"]["spec"]
c = spec["containers"][0]
env = {e["name"]: e.get("value") for e in c["env"]}
assert json.loads(env["FILEDECK_SOURCES"]) == [{"name": "hoarddb", "type": "objectstore", "host": "http://hoarddb-objectstore.hoarddb.svc.cluster.local:8080", "root": "/", "secretRef": "filedeck-s3", "options": {"region": "auto"}}], env["FILEDECK_SOURCES"]
assert not any(k.startswith("AWS_") or "SECRET" in k.upper() or "ACCESS_KEY" in k.upper() for k in env), "a credential must not be an env value"
m = [m for m in c["volumeMounts"] if m["name"] == "src-hoarddb"]
assert m == [{"name": "src-hoarddb", "mountPath": "/var/run/filedeck/sources/hoarddb", "readOnly": True}], m
v = [v for v in spec["volumes"] if v["name"] == "src-hoarddb"]
assert v and v[0]["secret"]["secretName"] == "filedeck-s3" and v[0]["secret"]["optional"] is True, v
'
# the same name as a plain source, or twice, fails the render (a source is found by its name)
if helm template t k8s -s templates/hub.yaml --set 'sources[0].name=hoarddb' --set 'sources[0].type=sftp' --set 'sources[0].host=h' \
  --set 'objectStores[0].name=hoarddb' --set 'objectStores[0].endpoint=http://h:8080' --set 'objectStores[0].existingSecret=filedeck-s3' >/dev/null 2>&1; then
  echo "an object store named like a source must fail the render" >&2; exit 1
fi
if helm template t k8s -s templates/hub.yaml --set 'objectStores[0].name=a' --set 'objectStores[0].endpoint=http://h:8080' --set 'objectStores[0].existingSecret=s' \
  --set 'objectStores[1].name=a' --set 'objectStores[1].endpoint=http://h:8080' --set 'objectStores[1].existingSecret=s' >/dev/null 2>&1; then
  echo "two object stores with one name must fail the render" >&2; exit 1
fi
for bad in "objectStores[0].endpoint=" "objectStores[0].existingSecret=" "objectStores[0].name=Bad_Name"; do
  if helm template t k8s -s templates/hub.yaml --set 'objectStores[0].name=hoarddb' --set 'objectStores[0].endpoint=http://h:8080' --set 'objectStores[0].existingSecret=filedeck-s3' --set "$bad" >/dev/null 2>&1; then
    echo "object store with $bad must fail the render" >&2; exit 1
  fi
done

managed=$(helm template t k8s --set managedNodes.enabled=true)
case "$managed" in *$'kind: DaemonSet\n'*) ;; *) echo "managed chart must render the agent DaemonSet" >&2; exit 1 ;; esac
case "$managed" in *"name: filedeck-managed-reconciler"*) ;; *) echo "managed chart must render the reconciler" >&2; exit 1 ;; esac
if awk '/^kind: EndpointSlice$/{found=1} END{exit !found}' <<<"$managed"; then
  echo "offline chart must not render joined-node endpoints" >&2
  exit 1
fi
! grep -R -q 'lookup "v1" "Node"' k8s/templates || { echo "chart must not depend on Helm Node lookup" >&2; exit 1; }
scripts/test-managed-reconciler.sh
auth_managed=$(helm template t k8s --set managedNodes.enabled=true --set auth.enabled=true --set agentToken.secretName=filedeck-agent-token)
case "$auth_managed" in *"kind: ClusterRoleBinding"*) ;; *) exit 1 ;; esac
case "$auth_managed" in *"name: FILEDECK_AUTH"*) ;; *) exit 1 ;; esac
case "$auth_managed" in *"name: FILEDECK_PAM_SERVICE"*) ;; *) exit 1 ;; esac
case "$auth_managed" in *"SYS_CHROOT"*) ;; *) exit 1 ;; esac
case "$auth_managed" in *'dynacom.dev/filedeck-managed-agent: "true"'*) ;; *) exit 1 ;; esac
witness=$(helm template witness k8s --set fullnameOverride=custom --set managedNodes.enabled=true)
case "$witness" in *'app.kubernetes.io/name: custom'*'app.kubernetes.io/instance: witness'*) ;; *) echo "chart name and release instance labels differ incorrectly" >&2; exit 1 ;; esac
printf '%s\n' "$witness" | python3 -c '
import sys, yaml
docs = list(yaml.safe_load_all(sys.stdin))
reconciler = next(d for d in docs if d and d.get("kind") == "Deployment" and d["metadata"]["name"] == "custom-managed-reconciler")
container = reconciler["spec"]["template"]["spec"]["containers"][0]
assert {m["name"] for m in container["volumeMounts"]} == {"script", "heartbeat"}
assert container["securityContext"]["runAsNonRoot"] is True
assert {v["name"] for v in reconciler["spec"]["template"]["spec"]["volumes"]} == {"script", "heartbeat"}
agent = next(d for d in docs if d and d.get("kind") == "DaemonSet" and d["metadata"]["name"] == "custom-managed-agent")
assert "startupProbe" in agent["spec"]["template"]["spec"]["containers"][0]
print("parsed startup and volume mounts: OK")
# the reconciler is event driven: no sleep loop, a watch on nodes and pods, a liveness probe on each watch heartbeat
script = next(d for d in docs if d and d.get("kind") == "ConfigMap" and d["metadata"]["name"] == "custom-managed-reconciler")["data"]["reconcile.sh"]
assert "sleep \"$INTERVAL\"" not in script and "INTERVAL" not in script
assert "/api/v1/nodes?" in script and "allowWatchBookmarks=true" in script and "/pods?" in script
assert {e["name"] for e in container["env"]} >= {"WATCH_SECONDS"} and "INTERVAL" not in {e["name"] for e in container["env"]}
probe = " ".join(container["livenessProbe"]["exec"]["command"])
assert "heartbeat.$w" in probe and "nodes pods" in probe
role = next(d for d in docs if d and d.get("kind") == "Role" and d["metadata"]["name"] == "custom-managed-reconciler")
assert any("pods" in r["resources"] and "watch" in r["verbs"] for r in role["rules"])
cluster = next(d for d in docs if d and d.get("kind") == "ClusterRole" and d["metadata"]["name"] == "custom-managed-reconciler")
assert any("nodes" in r["resources"] and "watch" in r["verbs"] for r in cluster["rules"])
print("reconciler watches nodes and pods, no timer loop: OK")
'

test "$(printf '%s\n' "$hub" | awk '/name: FILEDECK_HUB_METRICS_PORT/{getline; gsub(/"/, "", $2); print $2}')" = 9091
test "$(printf '%s\n' "$hub" | awk '/- name: metrics/{getline; print $2}')" = 9091
if helm template t k8s -s templates/hub.yaml --set port=9091 >/dev/null 2>&1; then
  echo "hub chart accepted identical API and metrics ports"
  exit 1
fi


# Pod sign-in (k8sAuth): off by default, no RBAC; on, the hub reads the allowlist and may only create TokenReviews.
off=$(helm template t k8s)
case "$off" in *tokenreviews*|*FILEDECK_K8S_ALLOW*) echo "k8sAuth must render nothing by default" >&2; exit 1 ;; esac
pod=$(helm template t k8s --set-string 'k8sAuth.allow[0]=agents/*' --set-string 'k8sAuth.allow[1]=dynacom/scanner')
test "$(printf '%s\n' "$pod" | awk '/name: FILEDECK_K8S_ALLOW/{getline; print $2}')" = '"agents/*,dynacom/scanner"'
test "$(printf '%s\n' "$pod" | awk '/name: FILEDECK_K8S_AUDIENCE/{getline; print $2}')" = '"filedeck"'
test "$(printf '%s\n' "$pod" | awk '/resources: \["tokenreviews"\]/{getline; print $2}')" = '["create"]'
printf '%s\n' "$pod" | awk '/serviceAccountName: filedeck-hub$/{found=1} END {exit !found}'
printf '%s\n' "$pod" | awk '/kind: ClusterRoleBinding/{b=1} b && /name: filedeck-hub$/{found=1} END {exit !found}'
# Disk pressure (docs/disk-pressure.md): off by default. When on, the settings reach the agent; the host cgroup tree and the host process list are opt-in.
off=$(helm template t k8s --set 'nodes[0].name=a')
case "$off" in *FILEDECK_PRESSURE*|*host-cgroup*|*hostPID*|*SYS_PTRACE*) echo "disk pressure must render nothing by default" >&2; exit 1 ;; esac
on=$(helm template t k8s --set 'nodes[0].name=a' --set agent.pressure.enabled=true)
case "$on" in *"name: FILEDECK_PRESSURE"*) ;; *) echo "agent.pressure.enabled must set FILEDECK_PRESSURE" >&2; exit 1 ;; esac
case "$on" in *host-cgroup*|*hostPID*|*SYS_PTRACE*) echo "agent.pressure.enabled alone must not mount the cgroup tree or share the process list" >&2; exit 1 ;; esac
full=$(helm template t k8s --set 'nodes[0].name=a' --set agent.pressure.enabled=true --set agent.pressure.cgroupMount=true --set agent.pressure.hostPID=true)
for want in "mountPath: /host-cgroup" "path: /sys/fs/cgroup" "value: /host-cgroup" "hostPID: true" '"SYS_PTRACE"'; do
  case "$full" in *"$want"*) ;; *) echo "pressure render lacks: $want" >&2; exit 1 ;; esac
done
# filesystem pressure levels: off by default, on with agent.pressure.levels
case "$off" in *FILEDECK_PRESSURE_LEVELS*) echo "pressure levels must render nothing by default" >&2; exit 1 ;; esac
lv=$(helm template t k8s --set 'nodes[0].name=a' --set-json 'agent.pressure.levels={"default":{"reservePercent":1},"filesystems":[{"path":"/srv","growthBytes":5}]}')
case "$lv" in *"name: FILEDECK_PRESSURE_LEVELS"*) ;; *) echo "agent.pressure.levels must set FILEDECK_PRESSURE_LEVELS" >&2; exit 1 ;; esac
case "$lv" in *'\"growthBytes\":5'*) ;; *) echo "pressure levels must reach the agent as JSON" >&2; exit 1 ;; esac
lvm=$(helm template t k8s --set managedNodes.enabled=true --set-json 'agent.pressure.levels={"default":{"reservePercent":1}}')
case "$lvm" in *"FILEDECK_PRESSURE_LEVELS"*) ;; *) echo "managed pressure levels render lacks the setting" >&2; exit 1 ;; esac
# the host cgroup tree is read only
printf '%s\n' "$full" | awk '/name: host-cgroup$/ {f=1; next} f && /readOnly: true/ {ok=1} f && /^      volumes:/ {f=0} END {exit !ok}'
# liveness stays on the real listener
test "$(printf '%s\n' "$full" | awk '/name: agent$/ {a=1} a && !d && /livenessProbe:/ {getline; print $0; d=1}' | grep -c 'path: /healthz')" = 1
managedp=$(helm template t k8s --set managedNodes.enabled=true --set agent.pressure.enabled=true --set agent.pressure.cgroupMount=true --set agent.pressure.hostPID=true)
for want in "hostPID: true" "mountPath: /host-cgroup" "FILEDECK_PRESSURE_CGROUP_ROOT" "SYS_PTRACE"; do
  case "$managedp" in *"$want"*) ;; *) echo "managed pressure render lacks: $want" >&2; exit 1 ;; esac
done

# Size gauges and pod storage: off by default (no agent token, no RBAC); on, the agent gets pods get/list/watch only, the env and no extra hostPath.
for extra in "" "--set managedNodes.enabled=true"; do
  # shellcheck disable=SC2086
  off=$(helm template t k8s $extra)
  case "$off" in *FILEDECK_POD_STORAGE*|*FILEDECK_SIZE_GAUGES*|*filedeck-agent-pods*) echo "size gauges must render nothing by default" >&2; exit 1 ;; esac
  # shellcheck disable=SC2086
  on=$(helm template t k8s $extra --set agent.podStorage.enabled=true --set 'agent.sizeGauges={/data,/var/lib/kubelet}')
  printf '%s\n' "$on" | python3 -c '
import sys, yaml
docs = [d for d in yaml.safe_load_all(sys.stdin) if d]
role = next(d for d in docs if d["kind"] == "ClusterRole" and d["metadata"]["name"] == "filedeck-agent-pods")
assert role["rules"] == [{"apiGroups": [""], "resources": ["pods"], "verbs": ["get", "list", "watch"]}], role["rules"]
binding = next(d for d in docs if d["kind"] == "ClusterRoleBinding" and d["metadata"]["name"].startswith("filedeck-agent-pods"))
assert binding["subjects"][0]["name"] == "filedeck-agent"
agents = [d for d in docs if d["kind"] in ("Deployment", "DaemonSet") and d["spec"]["template"]["metadata"]["labels"].get("app.kubernetes.io/component") == "agent"]
assert agents, "no agent workload rendered"
for a in agents:
    spec = a["spec"]["template"]["spec"]
    assert spec["serviceAccountName"] == "filedeck-agent" and spec["automountServiceAccountToken"] is True
    c = spec["containers"][0]
    env = {e["name"]: e for e in c["env"]}
    assert env["FILEDECK_POD_STORAGE"]["value"] == "on"
    assert env["FILEDECK_SIZE_GAUGES"]["value"] == "/data\n/var/lib/kubelet"
    assert env["FILEDECK_POD_NODE_NAME"]["valueFrom"]["fieldRef"]["fieldPath"] == "spec.nodeName"
    assert [v["hostPath"]["path"] for v in spec["volumes"] if "hostPath" in v and v["name"] == "host"] == ["/"]
    for probe in ("readinessProbe", "livenessProbe", "startupProbe"):
        assert probe in c, probe
    if a["kind"] == "Deployment":
        assert a["spec"]["strategy"]["type"] == "RollingUpdate"
'
done
# MCP server: off by default; on, it needs a TLS Secret, has its own port, HTTPS probes, a Service port, grants and a NetworkPolicy
test -z "$(helm template t k8s | grep -E 'FILEDECK_MCP|name: mcp|hub-mcp|mcp-grants' || true)"
mcp_values=(--set hub.mcp.enabled=true --set hub.mcp.tls.secretName=mcp-tls
  --set 'hub.mcp.grants[0].id=ops' --set 'hub.mcp.grants[0].tokenSecret.name=mcp-ops' --set 'hub.mcp.grants[0].tokenSecret.key=tok'
  --set 'hub.mcp.grants[0].resources[0]=filedeck://nodes/web1/' --set 'hub.mcp.grants[0].tools[0]=filedeck_du')
mcp=(helm template t k8s "${mcp_values[@]}")
refuse() { if "$@" >/dev/null 2>&1; then echo "chart accepted: $*"; exit 1; fi; }
refuse helm template t k8s --set hub.mcp.enabled=true                                                    # no TLS Secret
refuse "${mcp[@]}" --set hub.mcp.port=8080                                                                # the API port
refuse "${mcp[@]}" --set hub.mcp.port=9091                                                                # the metrics port
refuse "${mcp[@]}" --set 'hub.mcp.grants[1].id=ops' --set 'hub.mcp.grants[1].tokenSecret.name=x' \
  --set 'hub.mcp.grants[1].resources[0]=filedeck://' --set 'hub.mcp.grants[1].tools[0]=*'                 # the same id twice
refuse "${mcp[@]}" --set 'hub.mcp.grants[1].id=Bad_Id' --set 'hub.mcp.grants[1].tokenSecret.name=x' \
  --set 'hub.mcp.grants[1].resources[0]=filedeck://' --set 'hub.mcp.grants[1].tools[0]=*'                 # a bad id
refuse "${mcp[@]}" --set 'hub.mcp.grants[1].id=empty' --set 'hub.mcp.grants[1].tokenSecret.name=x'        # no scope
refuse "${mcp[@]}" --set auth.enabled=true --set agentToken.secretName=agent-tok                                                                # sign-in on, no account
"${mcp[@]}" --set auth.enabled=true --set agentToken.secretName=agent-tok --set hub.mcp.account=svc >/dev/null
mcphub=$("${mcp[@]}" -s templates/hub.yaml)
postgres_mcphub=$(helm template t "$future_chart" "${mcp_values[@]}" "${postgres[@]}" -s templates/hub.yaml)
printf '%s\n' "$postgres_mcphub" | probe startup 'path: /mcp/healthz, port: mcp, scheme: HTTPS'
printf '%s\n' "$mcphub" | probe startup 'path: /healthz, port: http'
printf '%s\n' "$mcphub" | probe readiness 'path: /mcp/readyz'
printf '%s\n' "$mcphub" | probe liveness 'path: /mcp/healthz'
test "$(printf '%s\n' "$mcphub" | awk '/name: FILEDECK_MCP_PORT/{getline; gsub(/"/, "", $2); print $2}')" = 9092
test "$(printf '%s\n' "$mcphub" | awk '/name: FILEDECK_MCP_GRANTS_FILE/{getline; print $2}')" = /etc/filedeck/mcp/grants.json
test "$(printf '%s\n' "$mcphub" | awk '/name: FILEDECK_MCP_TLS_CERT/{getline; print $2}')" = /var/run/filedeck/mcp-tls/tls.crt
test "$(printf '%s\n' "$mcphub" | awk '/name: FILEDECK_MCP_TLS_KEY/{getline; print $2}')" = /var/run/filedeck/mcp-tls/tls.key
! grep -q FILEDECK_MCP_TOKEN <<<"$mcphub"                                                  # no single token any more
grep -q 'httpGet: {path: /mcp/healthz, port: mcp, scheme: HTTPS}' <<<"$mcphub"
grep -q 'httpGet: {path: /mcp/readyz, port: mcp, scheme: HTTPS}' <<<"$mcphub"
printf '%s\n' "$mcphub" | awk '/- name: mcp$/{c++} END {exit !(c >= 2)}' # the container port and the Service port
# the TLS Secret and each grant's token Secret are mounted read only; the token file is the Secret's key as `token`
printf '%s\n' "$mcphub" | awk '/- name: mcp-tls$/{f=1} f && /readOnly: true/{ok=1} END {exit !ok}'
printf '%s\n' "$mcphub" | awk '/- name: mcp-token-ops$/{f=1} f && /mountPath: \/var\/run\/filedeck\/mcp\/ops/{ok=1} END {exit !ok}'
printf '%s\n' "$mcphub" | awk '/- key: tok$/{getline; if ($2 == "token") ok=1} END {exit !ok}'
# the pod has no checksum of the grants: editing the list or a token must not roll the hub
! grep -q 'checksum/mcp' <<<"$mcphub"
grants=$("${mcp[@]}" -s templates/hub-mcp-grants.yaml)
# the grants ConfigMap has its own name, apart from the token Secrets (a Secret named like the release plus -mcp-grants is common)
grep -q 'name: filedeck-mcp-grant-scopes' <<<"$grants"
grep -q 'name: filedeck-mcp-grant-scopes' <<<"$mcphub"
! grep -q 'name: filedeck-mcp-grants$' <<<"$grants$mcphub"
grep -q 'grants.json: "\[{\\"id\\":\\"ops\\"' <<<"$grants"
grep -q 'filedeck://nodes/web1/' <<<"$grants"
grep -q '/var/run/filedeck/mcp/ops/token' <<<"$grants"
# H3: grant.paths renders when valid, and empty/null/relative/traversal values are rejected (never silently dropped)
paths_ok=$("${mcp[@]}" --set-json 'hub.mcp.grants[0].paths=["/data/media"]' -s templates/hub-mcp-grants.yaml)
grep -q '\\"paths\\":\[\\"/data/media\\"\]' <<<"$paths_ok"
for bad_paths in '[]' 'null' '["../x"]' '["/data/../etc"]' '["rel"]' '["/data/./x"]' '[""]'; do
  refuse "${mcp[@]}" --set-json "hub.mcp.grants[0].paths=$bad_paths"
done
# N8: unknown grant keys (such as misspelt `path` instead of `paths`) fail render instead of failing open
refuse "${mcp[@]}" --set-json 'hub.mcp.grants[0].path=["/data/media"]'
refuse "${mcp[@]}" --set-json 'hub.mcp.grants[0].path=["/data/media"]' -s templates/hub-mcp-grants.yaml
# The public route points at the http port only
test -z "$("${mcp[@]}" --set 'route.enabled=true' -s templates/httproute.yaml 2>/dev/null | grep -E 'mcp|9092' || true)"
# With hub.networkPolicy.enabled true (the default), the MCP policy must not open http/metrics; only the MCP port for listed peers.
default_mcp_np=$("${mcp[@]}" -s templates/hub-mcp-networkpolicy.yaml)
! grep -q 'port: http' <<<"$default_mcp_np"
! grep -q 'port: metrics' <<<"$default_mcp_np"
! grep -q 'port: mcp' <<<"$default_mcp_np"
# When hub.networkPolicy.enabled is explicitly false (with auth.enabled=true), the MCP policy keeps the other hub ports open.
open=$("${mcp[@]}" --set hub.networkPolicy.enabled=false --set auth.enabled=true --set agentToken.secretName=agent-tok --set hub.mcp.account=svc -s templates/hub-mcp-networkpolicy.yaml)
test "$(printf '%s\n' "$open" | awk '/- port:/{print $3}' | tr '\n' ' ')" = 'http metrics '
printf '%s\n' "$open" | awk '/port: mcp/{found=1} END {exit found}'
peers=$("${mcp[@]}" --set hub.networkPolicy.enabled=false --set auth.enabled=true --set agentToken.secretName=agent-tok --set hub.mcp.account=svc -s templates/hub-mcp-networkpolicy.yaml --set-string 'hub.mcp.allowFrom[0].podSelector.matchLabels.role=client')
test "$(printf '%s\n' "$peers" | awk '/- port:/{print $3}' | tr '\n' ' ')" = 'http metrics mcp '
printf '%s\n' "$peers" | awk '/role: client/{found=1} END {exit !found}'
# With the hub policy on, the MCP policy must not widen it: only the MCP port, only the listed peers
both=$("${mcp[@]}" -s templates/hub-mcp-networkpolicy.yaml --set hub.networkPolicy.enabled=true --set-string 'hub.mcp.allowFrom[0].podSelector.matchLabels.role=client')
test "$(printf '%s\n' "$both" | awk '/- port:/{print $3}' | tr '\n' ' ')" = 'mcp '
test -z "$(helm template t k8s -s templates/hub-mcp-networkpolicy.yaml 2>/dev/null || true)" || { echo "MCP policy rendered while MCP is off"; exit 1; }
# the session limit of one grant is always set; the allowed hosts only when listed (empty = any host), and they are not hub.allowedHosts
test "$(printf '%s\n' "$mcphub" | awk '/name: FILEDECK_MCP_SESSIONS_PER_GRANT/{getline; gsub(/"/, "", $2); print $2}')" = 32
! grep -q FILEDECK_MCP_ALLOWED_HOSTS <<<"$mcphub"
! grep -q FILEDECK_MCP_ALLOWED_HOSTS <<<"$("${mcp[@]}" -s templates/hub.yaml --set 'hub.allowedHosts[0]=files.example.org')"
hosts=$("${mcp[@]}" -s templates/hub.yaml --set 'hub.mcp.allowedHosts[0]=filedeck-hub.apps.svc:9092' --set 'hub.mcp.allowedHosts[1]=filedeck-hub.apps.svc')
test "$(printf '%s\n' "$hosts" | awk '/name: FILEDECK_MCP_ALLOWED_HOSTS/{getline; gsub(/"/, "", $2); print $2}')" = 'filedeck-hub.apps.svc:9092,filedeck-hub.apps.svc'
# With the Tailscale sidecar on and no other hub policy, the MCP policy isolates the pod, so it must allow the UDP port of tailscaled
sidecar=("${mcp[@]}" --set hub.networkPolicy.enabled=false --set auth.enabled=true --set agentToken.secretName=agent-tok --set hub.mcp.account=svc --set hub.trustedProxies=1
  --set auth.tailscale.sidecar.enabled=true --set auth.tailscale.sidecar.authKey.secretName=ts-key --set auth.tailscale.sidecar.image.repository=ts --set auth.tailscale.sidecar.image.tag=v1)
udp=$("${sidecar[@]}" -s templates/hub-mcp-networkpolicy.yaml)
printf '%s\n' "$udp" | awk '/- port: 41641/{getline; if ($2 == "UDP") ok=1} END {exit !ok}'
! grep -q 'protocol: UDP' <<<"$open"                                                          # no sidecar, no UDP rule
! grep -q 'protocol: UDP' <<<"$("${sidecar[@]}" -s templates/hub-mcp-networkpolicy.yaml --set hub.networkPolicy.enabled=true)"
grep -A1 'name: TS_TAILSCALED_EXTRA_ARGS' <<<"$("${sidecar[@]}" -s templates/hub.yaml)" | grep -q -- '--port=41641'
# the UDP port must be a real port: the chart refuses to render with 0, 70000 or a word
for bad in 0 70000 -5; do
  if "${sidecar[@]}" --set "auth.tailscale.sidecar.udpPort=$bad" >/dev/null 2>&1; then echo "udpPort $bad must not render" >&2; exit 1; fi
done
"${sidecar[@]}" --set auth.tailscale.sidecar.udpPort=65535 >/dev/null

# Per-node scan deny list (FILEDECK_SCAN_DENY): off by default, per-node overrides global
test "$(helm template t k8s -s templates/agents.yaml | grep -c 'FILEDECK_SCAN_DENY' || true)" = 0 || { echo "default agent must not render FILEDECK_SCAN_DENY" >&2; exit 1; }
deny_node=$(helm template t k8s -s templates/agents.yaml --set 'nodes[0].name=node-a' --set 'nodes[0].scanDenyPaths[0]=/' --set 'nodes[1].name=node-b')
printf '%s\n' "$deny_node" | python3 -c '
import sys, yaml
docs = [d for d in yaml.safe_load_all(sys.stdin) if d and d.get("kind") == "Deployment"]
by_name = {d["metadata"]["name"]: {e["name"]: e.get("value") for e in d["spec"]["template"]["spec"]["containers"][0]["env"]} for d in docs}
assert by_name["filedeck-agent-node-a"].get("FILEDECK_SCAN_DENY") == "/", by_name["filedeck-agent-node-a"]
assert "FILEDECK_SCAN_DENY" not in by_name["filedeck-agent-node-b"], by_name["filedeck-agent-node-b"]
'

# Per-node agent image override: agents.<node>.image or nodes[].image, digest wins over tag
img_ov=$(helm template t k8s -s templates/agents.yaml \
  --set 'nodes[0].name=node-a' --set 'nodes[1].name=node-b' --set 'nodes[2].name=node-c' \
  --set 'agents.node-a.image.tag=0.8.6' \
  --set 'agents.node-b.image.tag=0.8.6' --set 'agents.node-b.image.digest=sha256:deadbeef' \
  --set 'nodes[2].image.tag=0.8.7')
printf '%s\n' "$img_ov" | python3 -c '
import sys, yaml
docs = [d for d in yaml.safe_load_all(sys.stdin) if d and d.get("kind") == "Deployment"]
by_name = {d["metadata"]["name"]: d["spec"]["template"]["spec"]["containers"][0]["image"] for d in docs}
assert by_name["filedeck-agent-node-a"].endswith(":0.8.6"), by_name
assert by_name["filedeck-agent-node-b"].endswith("@sha256:deadbeef"), by_name
assert by_name["filedeck-agent-node-c"].endswith(":0.8.7"), by_name
'

echo "chart render check passed"

# The holder table (eBPF): nothing of it in a default render; with it on, every agent pod gets the helper, the capabilities, the host pid space and the BTF mount.
off=$(helm template t k8s --set managedNodes.enabled=true --set 'nodes[0].name=a' --set 'nodes[0].nodeName=a')
for name in FILEDECK_HOLDERS hostPID /sys/kernel/btf; do
  case "$off" in *"$name"*) echo "a default render must not mention $name" >&2; exit 1 ;; esac
done
on=$(helm template t k8s --set agent.holders.ebpf=true --set agent.holders.ringMb=32 --set managedNodes.enabled=true --set 'nodes[0].name=a' --set 'nodes[0].nodeName=a')
test "$(printf '%s\n' "$on" | grep -c 'hostPID: true')" = 2 || { echo "the holder table needs hostPID in the agent pods and the managed agent pods" >&2; exit 1; }
test "$(printf '%s\n' "$on" | grep -c 'FILEDECK_HOLDERS_RING_MB')" = 2
test "$(printf '%s\n' "$on" | grep -c '/sys/kernel/btf')" -ge 4
test "$(printf '%s\n' "$on" | grep -c -E '"BPF", "PERFMON"|BPF, PERFMON')" = 2
printf '%s\n' "$on" | grep -A1 'FILEDECK_HOLDERS_RING_MB' | grep -q '"32"' || { echo "the ring size value is not passed" >&2; exit 1; }
test "$(printf '%s\n' "$on" | grep -c -E '"SYS_PTRACE"|SYS_PTRACE\]')" = 2 || { echo "the holder table needs SYS_PTRACE in both agent pods (it reads the mount namespaces of other users)" >&2; exit 1; }
