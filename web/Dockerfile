# syntax=docker/dockerfile:1
#
# P13.8 — the Angular UI as static files behind nginx. Build context: web/ (own .dockerignore).
#   docker build -t movies-web:dev web
#
# Base images pinned by digest (as the API image, P9.1). Refresh deliberately:
#   docker buildx imagetools inspect node:26.13.1-bookworm-slim
#   docker buildx imagetools inspect nginx:1.30.9-alpine-slim
ARG NODE_IMAGE=node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9
# Official nginx stable 1.30.9, alpine-slim (Docker Hub index digest, published 2026-12-12).
# Was nginxinc/nginx-unprivileged until 2026-12-14: that image stopped following releases
# (last build 2026-10-19 = 1.30.6, while 1.30.7–1.30.9 shipped security fixes) and the CI trivy
# gate needed CVE exceptions for it. Non-root does not come from the base image: nginx.conf runs
# without root (listen 8080, pid + temp paths under /tmp, no `user` directive) and `USER 101`
# below = the image's own `nginx` user (UID/GID 101). The image's /docker-entrypoint.d scripts
# can't edit the unused conf.d/default.conf as UID 101 on a read-only root fs: they log that and
# go on (nginx.conf doesn't include conf.d).
ARG NGINX_IMAGE=nginx:1.30.9-alpine-slim@sha256:2192246648c6f5e77d39051cc572201eca0eb006a4bad0347eeab4768415b682

# --- build: production bundle -------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /web
COPY package.json package-lock.json ./
# Dev dependencies are needed to build (Angular CLI, Tailwind); none of them reaches the runtime
# stage. --ignore-scripts: no install-time code runs (the build doesn't need it, P13.1).
RUN --mount=type=cache,target=/root/.npm \
    npm ci --ignore-scripts --no-audit --no-fund
COPY angular.json tsconfig.json tsconfig.app.json .postcssrc.json ./
COPY public ./public
COPY src ./src
ENV NG_CLI_ANALYTICS=false
RUN npx ng build --configuration production

# --- runtime: nginx + static files only (no Node, no node_modules) -------------------------
FROM ${NGINX_IMAGE} AS runtime
# Files owned by root, readable by UID 101: the server cannot rewrite what it serves.
COPY nginx/nginx.conf /etc/nginx/nginx.conf
COPY nginx/security-headers.conf /etc/nginx/security-headers.conf
COPY --from=build /web/dist/movies-web/browser /usr/share/movies-web
# A broken config fails the build, not the rollout.
RUN nginx -t
USER 101:101
EXPOSE 8080
