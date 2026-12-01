# One image, two modes: FILEDECK_MODE=agent (per node, hostPath mounted at /host)
# or FILEDECK_MODE=hub (serves the SPA and proxies to the agents).

# The host helpers (server/native/host: filedeck-id, filedeck-pam) run inside the machine's own root against its glibc, NSS and
# PAM modules (server/src/host-helpers.ts), so they are dynamic glibc programs built against an old glibc: the build fails when
# they need a symbol version newer than GLIBC_2.17, so that they start on old machines too. libpam0g-dev gives filedeck-pam the
# PAM headers; it loads the machine's own libpam.so.0 at run time.
FROM debian:bullseye-slim@sha256:e5b6442dd2e9684cf5e87d8338b5968f3b348636fc0be6d7850a381e3731a2bd AS hostbuild
# Bullseye is past its support period: its packages are only on archive.debian.org now (the normal mirrors list them but no longer
# serve the files). Bullseye is used for its glibc 2.31, so the helpers link only to symbol versions old machines have (checked below).
RUN printf 'deb http://archive.debian.org/debian bullseye main\ndeb http://archive.debian.org/debian-security bullseye-security main\n' > /etc/apt/sources.list \
 && rm -f /etc/apt/sources.list.d/* \
 && apt-get update \
 && apt-get install -y --no-install-recommends gcc libc6-dev libpam0g-dev binutils \
 && rm -rf /var/lib/apt/lists/*
COPY server/native/host /src/host
RUN set -e; mkdir /out; \
    for f in /src/host/*.c; do gcc -O2 -Wall -o "/out/$(basename "$f" .c)" "$f" -Wl,--as-needed -ldl; done; \
    newest=$(objdump -T /out/* | grep -o 'GLIBC_[0-9.]*' | sort -uV | tail -1); \
    echo "host helpers: newest glibc symbol version $newest"; \
    if [ -z "$newest" ] || [ "$(printf '%s\nGLIBC_2.17\n' "$newest" | sort -V | tail -1)" != "GLIBC_2.17" ]; then \
      echo "host helpers: need ${newest:-no glibc symbols}, the limit is GLIBC_2.17" >&2; exit 1; \
    fi

FROM node:22-alpine@sha256:0a7108bf6c7bf5de370ffb1a3ed6be93d405b43ff159f681a8d18c0e2bc2e402 AS build
WORKDIR /src
# bsdtar (libarchive), 7zip and qpdf are needed by the archive and PDF integration tests too; ffmpeg by the thumbnail tests; git by the pull request diff tests;
# samba-client by the test that runs the real smbclient with the options the code passes (the same package the final image ships).
RUN apk add --no-cache libarchive-tools 7zip qpdf samba-client ffmpeg git
# gcc, musl and the kernel headers build the static fanotify helper (server/native).
RUN apk add --no-cache gcc musl-dev linux-headers
COPY server/native server/native
RUN gcc -O2 -Wall -static -o /usr/local/bin/filedeck-fanwatch server/native/filedeck-fanwatch.c
# The launcher that confines helper programs (git, archive tools) to the folders they are given (Landlock, server/src/sandbox.ts).
RUN gcc -O2 -Wall -static -o /usr/local/bin/filedeck-sandbox server/native/filedeck-sandbox.c
# The rename that never replaces what is at the destination (renameat2 with RENAME_NOREPLACE, server/src/noreplace.ts).
RUN gcc -O2 -Wall -static -o /usr/local/bin/filedeck-rename server/native/filedeck-rename.c
# The eBPF block IO tracer (server/native/filedeck-iotrace.*): clang builds its BPF program, which is embedded in the static loader (libbpf, libelf, zlib and zstd
# are linked in, so the runtime image needs none of them). The program is read as CO-RE against the node's own kernel BTF when it starts. Only the build stage has the toolchain.
RUN apk add --no-cache clang libbpf-dev elfutils-dev zlib-static zstd-static
RUN set -e; case "$(uname -m)" in x86_64) a=x86;; aarch64) a=arm64;; *) echo "filedeck-iotrace: no BPF target for $(uname -m)" >&2; exit 1;; esac; \
    clang -O2 -g -Wall -target bpf "-D__TARGET_ARCH_$a" -I server/native -c server/native/filedeck-iotrace.bpf.c -o /tmp/filedeck-iotrace.bpf.o; \
    gcc -O2 -Wall -static '-DIOTRACE_BPF_OBJ="/tmp/filedeck-iotrace.bpf.o"' -o /usr/local/bin/filedeck-iotrace server/native/filedeck-iotrace.c -lbpf -lelf -lz -lzstd; \
    rm /tmp/filedeck-iotrace.bpf.o
# The holder table's eBPF helper (server/native/filedeck-holders.*), built the same way: the BPF program with clang, embedded in a static loader.
RUN set -e; case "$(uname -m)" in x86_64) a=x86;; aarch64) a=arm64;; *) echo "filedeck-holders: no BPF target for $(uname -m)" >&2; exit 1;; esac; \
    clang -O2 -g -Wall -target bpf -mcpu=v3 "-D__TARGET_ARCH_$a" -I server/native -c server/native/filedeck-holders.bpf.c -o /tmp/filedeck-holders.bpf.o; \
    gcc -O2 -Wall -static '-DHOLDERS_BPF_OBJ="/tmp/filedeck-holders.bpf.o"' -o /usr/local/bin/filedeck-holders server/native/filedeck-holders.c -lbpf -lelf -lz -lzstd; \
    rm /tmp/filedeck-holders.bpf.o
COPY package.json package-lock.json tsconfig.base.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --no-audit --no-fund
COPY server server
# the chart's capability list, which a launcher test reads so that the test and the chart cannot drift
COPY k8s/templates/agents.yaml k8s/templates/agents.yaml
COPY web web
# the skip gate, which its own test runs
COPY scripts/check-test-skips.mjs scripts/check-test-skips.mjs
RUN npm run typecheck \
 && npm run build \
 && FILEDECK_REQUIRE_SANDBOX=1 FILEDECK_REQUIRE_SMBCLIENT=1 FILEDECK_REQUIRE_IOTRACE=1 FILEDECK_REQUIRE_HOLDERS=1 npm test && npm prune --omit=dev --workspace=server

FROM node:22-alpine@sha256:0a7108bf6c7bf5de370ffb1a3ed6be93d405b43ff159f681a8d18c0e2bc2e402
# libuv's file pool (4 threads by default) is the limit on parallel stat calls; the size walk keeps up to 32 in flight
ENV NODE_ENV=production FILEDECK_STATIC=/app/web PORT=8080 UV_THREADPOOL_SIZE=64
# The image does not fall back to unconfined helper programs: without Landlock the Git features answer an error (see the README, "Sandbox").
ENV FILEDECK_SANDBOX=require
WORKDIR /app
# libarchive's bsdtar does zip/tar.*/7z encode and decode for the archive jobs, 7zip (7zz) the password-protected
# (AES-256 zip, 7z with header encryption) and split-volume archives;
# qpdf decrypts password-protected PDFs for the preview (the password arrives on stdin);
# git backs the read-only Git status and details (server/src/git.ts; also used by its tests);
# samba-client's smbclient backs the SMB network sources (hub mode);
# ffmpeg makes the image/video thumbnails (run as an unprivileged child, see server/src/thumbs.ts);
# git (read-only, never writes) backs the pull request diff view of a repository folder;
# `apk upgrade` keeps the base packages on patched versions for the Trivy gate.
RUN apk upgrade --no-cache && apk add --no-cache libarchive-tools 7zip qpdf samba-client ffmpeg git
# fanotify helper: only started when the chart's agent.fanotify.enabled sets FILEDECK_FANWATCH (it needs CAP_SYS_ADMIN).
COPY --from=build /usr/local/bin/filedeck-fanwatch /usr/local/bin/filedeck-fanwatch
# eBPF block IO tracer: only started when the chart's agent.pressure.ebpf sets FILEDECK_IOTRACE (it needs CAP_BPF and CAP_PERFMON and kernel BTF).
COPY --from=build /usr/local/bin/filedeck-iotrace /usr/local/bin/filedeck-iotrace
# eBPF holder table: only started when the chart's agent.holders.ebpf sets FILEDECK_HOLDERS (it needs CAP_BPF, CAP_PERFMON, hostPID and kernel BTF).
COPY --from=build /usr/local/bin/filedeck-holders /usr/local/bin/filedeck-holders
# Sandbox launcher: used for every Git command when the kernel has Landlock (FILEDECK_SANDBOX, set to require below).
COPY --from=build /usr/local/bin/filedeck-sandbox /usr/local/bin/filedeck-sandbox
# No-replace rename: places a folder (and a file where the filesystem has no hard links) in a move or copy without overwrite.
COPY --from=build /usr/local/bin/filedeck-rename /usr/local/bin/filedeck-rename
# Host helpers (sign-in on): run from here by descriptor inside the machine's root (the launcher's --chroot --exec-outside, server/src/host-helpers.ts).
COPY --from=hostbuild /out/ /usr/local/lib/filedeck/host/
COPY --from=build /src/node_modules node_modules
# Dependencies npm could not hoist to the root (a version the web workspace does not share) live beside the server.
COPY --from=build /src/server/node_modules server/node_modules
COPY --from=build /src/package.json package.json
COPY --from=build /src/server/package.json server/package.json
COPY --from=build /src/server/dist server/dist
COPY --from=build /src/web/dist web
# Alpine ships npm/yarn, which this image never runs; drop them to shrink the scan surface.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /opt/yarn* /usr/local/bin/yarn*
# `filedeck du ...` works inside the image (docker exec / kubectl-free: any shell in the container).
RUN chmod +x server/dist/cli.js && ln -s /app/server/dist/cli.js /usr/local/bin/filedeck
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["wget", "-qO-", "http://127.0.0.1:8080/healthz"]
CMD ["node", "server/dist/main.js"]
