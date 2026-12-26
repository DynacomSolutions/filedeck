{{- define "filedeck.name" -}}
{{- default .Chart.Name .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "filedeck.image" -}}
{{- if .Values.image.digest -}}
{{- printf "%s@%s" .Values.image.repository .Values.image.digest -}}
{{- else -}}
{{- printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) -}}
{{- end -}}
{{- end -}}

{{- /* Per-node agent image override: agents.<node>.image or nodes[].image (digest wins over tag), falling back to image.*. */ -}}
{{- define "filedeck.agentImage" -}}
{{- $root := .root -}}
{{- $node := .node -}}
{{- $mapEntry := index ($root.Values.agents | default dict) $node.name -}}
{{- $ov := default (default dict $node.image) (and $mapEntry $mapEntry.image) -}}
{{- if kindIs "string" $ov -}}
{{- $ov -}}
{{- else if or $ov.digest $ov.tag -}}
{{- $repo := default $root.Values.image.repository $ov.repository -}}
{{- if $ov.digest -}}
{{- printf "%s@%s" $repo $ov.digest -}}
{{- else -}}
{{- printf "%s:%s" $repo $ov.tag -}}
{{- end -}}
{{- else -}}
{{- include "filedeck.image" $root -}}
{{- end -}}
{{- end -}}

{{- define "filedeck.labels" -}}
{{- include "filedeck.instanceLabels" (dict "root" . "instance" .Release.Name) -}}
{{- end -}}

{{- /* The common labels with app.kubernetes.io/instance set explicitly, for objects selected one by one
       (an agent per node, a scratch server per kind): `dict "root" $ "instance" "<release>-agent-<node>"`.
       `chartLabel` is optional and is used only where a pod template needs a stable upgrade label. */}}
{{- define "filedeck.instanceLabels" -}}
app.kubernetes.io/name: {{ include "filedeck.name" .root }}
app.kubernetes.io/instance: {{ .instance }}
app.kubernetes.io/part-of: filedeck
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
{{- if .chartLabel }}
helm.sh/chart: {{ .chartLabel }}
{{- else }}
helm.sh/chart: {{ printf "%s-%s" .root.Chart.Name .root.Chart.Version | replace "+" "_" }}
{{- end }}
{{- end -}}

{{- define "filedeck.agentName" -}}
{{- printf "filedeck-agent-%s" .name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "filedeck.agentInstance" -}}
{{- printf "%s-agent-%s" .root.Release.Name .node.name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- /* Name of the shared hub-to-agent Secret: the configured one, else the generated one, else empty (no token). */}}
{{- define "filedeck.agentTokenSecret" -}}
{{- if .Values.agentToken.secretName -}}
{{- .Values.agentToken.secretName -}}
{{- else if .Values.agentToken.generate -}}
{{- printf "%s-agent-token" (include "filedeck.name" .) -}}
{{- end -}}
{{- end -}}

{{- /* The Tailscale sign-in settings the chart refuses to render without. */}}
{{- define "filedeck.tailscaleChecks" -}}
{{- $t := .Values.auth.tailscale -}}
{{- $sc := $t.sidecar -}}
{{- if and (or $sc.enabled $t.headers $t.socket $t.handoffUrl) (not .Values.auth.enabled) -}}
{{- fail "auth.tailscale needs auth.enabled" -}}
{{- end -}}
{{- if $sc.enabled -}}
{{- if not $sc.authKey.secretName -}}
{{- fail "auth.tailscale.sidecar needs authKey.secretName" -}}
{{- end -}}
{{- if not $sc.image.repository -}}
{{- fail "auth.tailscale.sidecar needs image.repository" -}}
{{- end -}}
{{- if not (or $sc.image.tag $sc.image.digest) -}}
{{- fail "auth.tailscale.sidecar needs image.tag or image.digest" -}}
{{- end -}}
{{- if lt (int .Values.hub.trustedProxies) 1 -}}
{{- fail "auth.tailscale.sidecar needs hub.trustedProxies of 1 or more (Serve ends TLS and sends X-Forwarded-Proto and X-Forwarded-For)" -}}
{{- end -}}
{{- if or (lt (int $sc.listenPort) 1) (gt (int $sc.listenPort) 65535) (eq (int $sc.listenPort) (int .Values.port)) -}}
{{- fail "auth.tailscale.sidecar.listenPort must be a port from 1 to 65535 and not the hub port" -}}
{{- end -}}
{{- if or (lt (int $sc.udpPort) 1) (gt (int $sc.udpPort) 65535) -}}
{{- fail "auth.tailscale.sidecar.udpPort must be a port from 1 to 65535" -}}
{{- end -}}
{{- else if and (or $t.headers $t.socket) (not $t.proxies) -}}
{{- fail "auth.tailscale.headers or socket needs proxies" -}}
{{- end -}}
{{- end -}}

{{- /* The socket tailscaled makes in the sidecar; the hub container mounts the same folder. */}}
{{- define "filedeck.tailscaleSocketDir" -}}/var/run/tailscale{{- end -}}

{{- /* FILEDECK_TAILSCALE_LISTEN: the identity listener. With the sidecar it is an address tailscaled never dials (it forwards to 127.0.0.1 and ::1). */}}
{{- define "filedeck.tailscaleListen" -}}
{{- if .Values.auth.tailscale.listen -}}{{ .Values.auth.tailscale.listen }}
{{- else if .Values.auth.tailscale.sidecar.enabled -}}127.0.0.2:{{ .Values.auth.tailscale.sidecar.listenPort }}
{{- end -}}
{{- end -}}

{{- /* FILEDECK_TAILSCALE_PROXIES: the listed proxies, and the loopback entries when the sidecar is on. */}}
{{- define "filedeck.tailscaleProxies" -}}
{{- $l := .Values.auth.tailscale.proxies | default list -}}
{{- if .Values.auth.tailscale.sidecar.enabled -}}
{{- $l = concat (list "127.0.0.1/32" "::1/128") $l -}}
{{- end -}}
{{- join "," ($l | uniq) -}}
{{- end -}}

{{- /* The serve configuration: HTTPS 443 on the device to the hub's port in the same pod. */}}
{{- define "filedeck.tailscaleServe" -}}
{{- dict "TCP" (dict "443" (dict "HTTPS" true)) "Web" (dict "${TS_CERT_DOMAIN}:443" (dict "Handlers" (dict "/" (dict "Proxy" (printf "http://127.0.0.2:%v" (int .Values.auth.tailscale.sidecar.listenPort)))))) | toPrettyJson -}}
{{- end -}}

{{- /* Checks of hub.mcp.grants: a unique id, a token Secret, and a scope that is written out (an empty scope is a mistake, not "everything"). */}}
{{- define "filedeck.mcpGrantChecks" -}}
{{- $seen := dict -}}
{{- $allowedGrantKeys := list "id" "tokenSecret" "resources" "tools" "paths" "account" -}}
{{- range $i, $g := .Values.hub.mcp.grants -}}
{{- range $k, $_ := $g -}}
{{- if not (has $k $allowedGrantKeys) -}}
{{- fail (printf "hub.mcp.grants[%d] has unknown key %q (allowed: id, tokenSecret, resources, tools, paths, account)" $i $k) -}}
{{- end -}}
{{- end -}}
{{- if not (regexMatch "^[a-z0-9][a-z0-9-]{0,31}$" (toString ($g.id | default ""))) -}}
{{- fail (printf "hub.mcp.grants[%d].id must be 1 to 32 characters of a-z, 0-9 and - (it is a metrics label)" $i) -}}
{{- end -}}
{{- if hasKey $seen $g.id -}}{{- fail (printf "hub.mcp.grants has the id %q twice" $g.id) -}}{{- end -}}
{{- $_ := set $seen $g.id true -}}
{{- if not (and $g.tokenSecret $g.tokenSecret.name) -}}{{- fail (printf "hub.mcp.grants[%d].tokenSecret.name is required" $i) -}}{{- end -}}
{{- if not $g.resources -}}{{- fail (printf "hub.mcp.grants[%d].resources must list URI templates or prefixes (filedeck:// is everything)" $i) -}}{{- end -}}
{{- if not $g.tools -}}{{- fail (printf "hub.mcp.grants[%d].tools must list tool names (* is every tool)" $i) -}}{{- end -}}
{{- if hasKey $g "paths" -}}
{{- if not (and (kindIs "slice" $g.paths) (gt (len $g.paths) 0)) -}}
{{- fail (printf "hub.mcp.grants[%d].paths must be a non-empty list of absolute POSIX paths" $i) -}}
{{- end -}}
{{- range $j, $p := $g.paths -}}
{{- if not (and (kindIs "string" $p) (hasPrefix "/" $p) (not (contains "\x00" $p))) -}}
{{- fail (printf "hub.mcp.grants[%d].paths[%d] must be a non-empty absolute POSIX path without NUL bytes" $i $j) -}}
{{- end -}}
{{- range (splitList "/" $p) -}}
{{- if or (eq . "..") (eq . ".") -}}
{{- fail (printf "hub.mcp.grants[%d].paths[%d] must not contain '.' or '..' path segments" $i $j) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if and $.Values.auth.enabled (not $g.account) (not $.Values.hub.mcp.account) -}}
{{- fail (printf "hub.mcp.grants[%d] needs an account (or set hub.mcp.account) when auth.enabled is true" $i) -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- /*
  The hub's network sources as one JSON array: `sources` as written, then each `objectStores` entry as a source of type objectstore
  (read-only S3 API, every bucket of the store). Only non-secret fields: the credentials come from the Secret the entry names.
*/}}
{{- define "filedeck.allSources" -}}
{{- $out := list -}}
{{- $names := dict -}}
{{- range .Values.sources -}}{{- $out = append $out . -}}{{- $_ := set $names (toString .name) true -}}{{- end -}}
{{- range $i, $o := .Values.objectStores -}}
{{- if not (regexMatch "^[a-z0-9][a-z0-9-]{0,31}$" (toString ($o.name | default ""))) -}}
{{- fail (printf "objectStores[%d].name must be 1 to 32 characters of a-z, 0-9 and -" $i) -}}
{{- end -}}
{{- if hasKey $names (toString $o.name) -}}{{- fail (printf "objectStores[%d].name %q is already the name of a source or of another object store: every source needs its own name" $i $o.name) -}}{{- end -}}
{{- $_ := set $names (toString $o.name) true -}}
{{- if not $o.endpoint -}}{{- fail (printf "objectStores[%d].endpoint is required (for example http://hoarddb-objectstore.hoarddb.svc.cluster.local:8080)" $i) -}}{{- end -}}
{{- if not $o.existingSecret -}}{{- fail (printf "objectStores[%d].existingSecret is required: the Secret with accessKeyId and secretAccessKey" $i) -}}{{- end -}}
{{- $s := dict "name" $o.name "type" "objectstore" "host" $o.endpoint "root" "/" "secretRef" $o.existingSecret -}}
{{- if $o.region -}}{{- $_ := set $s "options" (dict "region" $o.region) -}}{{- end -}}
{{- $out = append $out $s -}}
{{- end -}}
{{- toJson $out -}}
{{- end -}}

{{- /* Reject required pod affinity unless it excludes the generated anti-affinity selector. */ -}}
{{- define "filedeck.hubPodAffinityCheck" -}}
{{- $hubLabels := .hubSelector.matchLabels -}}
{{- $namespace := .root.Release.Namespace -}}
{{- $namespaceNameKey := "kubernetes.io/metadata.name" -}}
{{- with get (.root.Values.hub.affinity | default dict) "podAffinity" -}}
{{- range .requiredDuringSchedulingIgnoredDuringExecution -}}
{{- /* Kubernetes uses the union of namespaces and namespaceSelector. */ -}}
{{- if not (has $namespace (.namespaces | default list)) -}}
{{- if eq .namespaceSelector nil -}}
{{- if .namespaces -}}
{{- continue -}}
{{- end -}}
{{- else -}}
{{- $names := .namespaceSelector.matchLabels | default dict -}}
{{- $excludesNamespace := and (hasKey $names $namespaceNameKey) (ne (get $names $namespaceNameKey) $namespace) -}}
{{- range .namespaceSelector.matchExpressions -}}
{{- if and (eq .key $namespaceNameKey) (eq .operator "In") (not (has $namespace (.values | default list))) -}}
{{- $excludesNamespace = true -}}
{{- end -}}
{{- end -}}
{{- if $excludesNamespace -}}
{{- continue -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $selector := .labelSelector | default dict -}}
{{- $excludesHubs := false -}}
{{- range $key, $value := $selector.matchLabels -}}
{{- if and (hasKey $hubLabels $key) (ne (get $hubLabels $key) $value) -}}
{{- $excludesHubs = true -}}
{{- end -}}
{{- end -}}
{{- range $selector.matchExpressions -}}
{{- if hasKey $hubLabels .key -}}
{{- $value := get $hubLabels .key -}}
{{- $values := .values | default list -}}
{{- if or (and (eq .operator "In") (not (has $value $values))) (and (eq .operator "NotIn") (has $value $values)) (eq .operator "DoesNotExist") -}}
{{- $excludesHubs = true -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if not $excludesHubs -}}
{{- fail "With hub.replicas >= 2, required hub pod affinity must exclude hub pods. Remove the term or use preferred pod affinity." -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "filedeck.hubReplicas" -}}
{{- $replicas := toString .Values.hub.replicas -}}
{{- if not (regexMatch "^[1-9][0-9]{0,9}$" $replicas) -}}
{{- fail "hub.replicas must be a positive integer no greater than 2147483647" -}}
{{- end -}}
{{- if gt (int64 $replicas) 2147483647 -}}
{{- fail "hub.replicas must be a positive integer no greater than 2147483647" -}}
{{- end -}}
{{- $replicas -}}
{{- end -}}

{{- define "filedeck.postgresVersionCheck" -}}
{{- $postgresServerSupported := true -}}
{{- if not $postgresServerSupported -}}
{{- fail "Postgres mode is disabled until the server supports it." -}}
{{- end -}}
{{- $minVersion := "0.14.1" -}}
{{- if .Values.image.digest -}}
{{- fail "Postgres mode requires a versioned image tag. Clear image.digest so the chart can verify the image version." -}}
{{- end -}}
{{- $tag := toString (default .Chart.AppVersion .Values.image.tag) -}}
{{- $constraint := printf ">= %s" $minVersion -}}
{{- if not (and (regexMatch "^v?[0-9]+[.][0-9]+[.][0-9]+$" .Chart.AppVersion) (regexMatch "^v?[0-9]+[.][0-9]+[.][0-9]+$" $tag) (semverCompare $constraint .Chart.AppVersion) (semverCompare $constraint $tag)) -}}
{{- fail (printf "Postgres mode requires both chart appVersion and image tag to be stable versions >= %s. Got appVersion %q and image tag %q." $minVersion .Chart.AppVersion $tag) -}}
{{- end -}}
{{- end -}}
