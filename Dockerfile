# syntax=docker/dockerfile:1
#
# One image for three processes (P9.1), selected by the command:
#   API (default):  node src/server.ts
#   Worker:         node src/worker.ts          (set SERVICE_NAME=movies-worker)
#   Migrations:     node scripts/migrate.ts up  (P9.4 Job)
#
# No build step: Node 26 strips TypeScript types at load time, so the image ships the
# .ts sources as they are. Type checking (`npx tsc -p .`) runs before the build, not in it.
#
# Base image pinned by digest (owner decision 2026-12-04): a tag is mutable, a digest is not,
# so a rebuild gets the same OS and Node bits until this line is changed on purpose.
# The digest is the multi-arch index of 26.13.1-bookworm-slim (Docker Hub, updated 2026-11-24).
# Check / refresh: docker buildx imagetools inspect node:26.13.1-bookworm-slim
ARG NODE_IMAGE=node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9

# --- deps: production node_modules only -------------------------------------------------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
# Only the manifests: this layer (and the npm ci below) is reused until they change.
COPY package.json package-lock.json ./
# --omit=dev: no vitest/typescript/supertest in the image.
# --ignore-scripts: no install-time code from the registry runs in the build. The only
#   prod package with an install script is protobufjs (a version check, not needed at runtime).
# The cache mount keeps ~/.npm between builds without putting it in a layer.
#
# Then remove TypeScript: @qdrant/js-client-rest declares `typescript` as a required
# peerDependency (types only; its runtime JS never imports it), so npm installs it even with
# --omit=dev. TypeScript 7 ships a native Go `tsc` (@typescript/typescript-linux-*): 15 HIGH
# CVEs in trivy (P9.1 scan, 2026-12-04) for code the app never runs. `--omit=peer` does not
# help: typescript is also our devDependency, so the lockfile does not flag it as peer-only.
# LAB: simplified — production would also fail the build if a removed package is imported
# (e.g. a smoke test that starts the image), instead of relying on a manual grep.
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && rm -rf node_modules/typescript node_modules/@typescript

# --- runtime -----------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
WORKDIR /app

# The runtime never calls npm (every process is `node <file>`, migrations included), but the
# base image bundles npm/npx/corepack with their own node_modules: 25 of the 32 node-pkg
# HIGH/CRITICAL findings in the P9.1 scan (tar, brace-expansion, undici 6) were npm's, not ours.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

# NODE_ENV is deliberately not set here: env.ts requires PG_SSL=verify-full when it is
# "production", and that is a per-environment decision (Deployment env), not an image one.

# Files stay owned by root and are only readable by the app user: a compromised process
# cannot rewrite its own code or dependencies.
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY migrations ./migrations
COPY scripts/migrate.ts ./scripts/migrate.ts

# Numeric UID:GID (the image's `node` user): Kubernetes `runAsNonRoot: true` can verify a
# number, but refuses to start a container whose USER is a name it cannot resolve.
USER 1000:1000

# 3000 = API (PORT), 3002 = worker /metrics (WORKER_METRICS_PORT). Documentation only.
EXPOSE 3000 3002

# Exec form: node is PID 1 and receives SIGTERM directly (server.ts / worker.ts handle it).
# A shell form (`CMD node ...`) would put /bin/sh in front, and sh does not forward signals.
# No HEALTHCHECK: Kubernetes ignores it and uses its own probes (/healthz, /readyz; P9.3).
# Tracing is not loaded by default: `--import ./src/instrumentation.ts` statically loads the
# OTel SDK; the Deployment adds it to the command when tracing is wanted.
CMD ["node", "src/server.ts"]
