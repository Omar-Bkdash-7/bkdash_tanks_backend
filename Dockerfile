# One build for every service there is or will be. The SERVICE build
# argument names an apps/<SERVICE> skeleton (npm run gen:service -- <name>);
# the same image pipeline then applies to every service (docs/tasks/m0.md
# M0.10.1, docs/design/16-libs.md).
#
#   docker build --build-arg SERVICE=<name> -t bkdash/<name> .
#
# Output contract (checked in verification): the container runs as the
# non-root user `appuser`, the entry is `node main.js` (ESM — the emitted
# output is ESM JavaScript, a minimal package.json marks it), the only
# runtime deps are the production dependencies plus the compiled @bkdash/*
# libraries materialized into node_modules, and the HEALTHCHECK speaks to
# /health/live purely with node's own fetch (node:24-slim carries no curl).
#
# Size/caching design (ADR-083, docs/OPTIMIZATION-RESULTS.md):
# - layers are content-addressed, so every service build already shares the
#   base and node_modules layers when their content matches; the stages below
#   are intentionally deterministic to keep that true;
# - the runtime dependency set is `npm ci --omit=dev --omit=peer
#   --omit=optional` plus scripts/prune-node-modules.mjs. Prisma 7 declares
#   the `prisma` CLI as an optional peer of @prisma/client, which npm installs
#   for a production build; omitting optional peers removes that ~270 MiB CLI
#   tree. The prune then drops source maps, declarations, alternate
#   libphonenumber builds and every Prisma compiler except the fast ESM
#   PostgreSQL one the generated clients import;
# - the migrate image installs only the Prisma CLI and `pg` (the seed's
#   driver), pinned from package-lock.json, then prunes the Studio UI, local
#   `prisma dev` database and other packages that migrate/seed never load.
#
# The base-runtime and deps-prod stages can also be tagged directly to warm
# the shared layers or to inspect them. Service builds do NOT require those
# tags: `docker build --build-arg SERVICE=… .` stays a one-command build:
#
#   docker build --target base-runtime -t bkdash/base:runtime .
#   docker build --target deps-prod -t bkdash/deps:prod .

ARG SERVICE

# ---------------------------------------------------------------------------
# base-runtime — the shared runtime filesystem contract: node:24-slim,
# appuser (uid/gid 10001) and WORKDIR /app. Every service image inherits it.
# ---------------------------------------------------------------------------
FROM node:24-slim AS base-runtime

# Debian publishes security fixes between node:24-slim releases, and
# security/README.md fails the gate on every fixable HIGH or CRITICAL. Taking
# them here keeps the runtime image honest without pinning a base digest: the
# upgrade is a no-op when the base is already current.
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

# The runtime entry is `node main.js`; it never runs npm, npx or corepack.
# Removing the bundled CLI drops its dependency tree from the shipped image —
# including the `tar` copy Trivy reports against npm itself (2026-12-03).
RUN rm -rf /usr/local/lib/node_modules/npm \
    /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

RUN groupadd --system --gid 10001 appuser \
    && useradd --system --uid 10001 --gid 10001 --home-dir /nonexistent \
       --no-create-home --shell /usr/sbin/nologin appuser

WORKDIR /app

# ---------------------------------------------------------------------------
# deps-prod — production-only node_modules for the runtime image.
#
# `--omit=peer` is required for the size win: @prisma/client's optional peer
# `prisma` is a devDependency of the repository, but npm treats it as a
# production peer and installs the CLI plus its studio/dev tooling (~270 MiB)
# unless peers are omitted. `--omit=optional` drops optional native/alternate
# implementations that this pure-JavaScript dependency set does not use.
# ---------------------------------------------------------------------------
FROM node:24-slim AS deps-prod
WORKDIR /deps
COPY package.json package-lock.json ./
COPY scripts/prune-node-modules.mjs ./scripts/
# DB_PROVIDERS tells the prune which Prisma query compiler(s) the generated
# clients load. All Bkdash schemas use PostgreSQL; add a provider here if that
# ever stops being true.
ARG DB_PROVIDERS=postgresql
# The source trees are mounted read-only for the prune's import guard only;
# they are not copied into this stage or into the image. The guard keeps the
# alternate libphonenumber builds if any app/lib imports a package subpath.
RUN --mount=type=cache,target=/root/.npm \
    --mount=type=bind,source=apps,target=/src/apps,readonly \
    --mount=type=bind,source=libs,target=/src/libs,readonly \
    npm ci --omit=dev --omit=peer --omit=optional --no-audit --no-fund \
         --fetch-retries=5 --fetch-retry-maxtimeout=60000 \
    && node scripts/prune-node-modules.mjs node_modules \
         --providers="$DB_PROVIDERS" --repo-root=/src

# ---------------------------------------------------------------------------
# build-base — the monorepo compiled as far as the shared libraries: full
# node_modules, the generated Prisma client of the requested service and
# dist/libs. The service image and the migration job both start from here.
# ---------------------------------------------------------------------------
FROM node:24-slim AS build-base
WORKDIR /build
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund \
         --fetch-retries=5 --fetch-retry-maxtimeout=60000
# The rest of the sources (apps, libs, prisma schemas, scripts); node_modules
# and dist are handled above/by the parts that exist.
COPY . .

ARG SERVICE
# The generated Prisma client must exist before the service compiles: the
# generator emits TS sources into apps/<SERVICE>/src/generated (ADR-002).
# Only the requested service is generated — Docker builds one service at a
# time, the shared libraries import no generated client, and the repository's
# own loop script keeps the per-service layout identical. The gateway has no
# schema, hence the guard.
RUN if [ -d "apps/$SERVICE/prisma/schema" ]; then \
      node scripts/prisma-loop.mjs generate "$SERVICE"; \
    fi

# The shared libraries compile first (their dist is what the runtime image
# materializes into node_modules) — with the repository TypeScript
# configuration directly, NOT `nest build`: the Nest CLI's tsconfig-paths
# hook rewrites `@bkdash/*` into source-relative specifiers
# (`../../contracts/src/index.js`), which only resolve in the source tree.
# Plain tsc keeps the aliases, which is exactly what the runtime layout of
# ADR-007 assumes (`node_modules/@bkdash/<lib>` packages).
RUN for lib in $(ls libs); do npx tsc -p "libs/$lib/tsconfig.lib.json" || exit 1; done

# ---------------------------------------------------------------------------
# build — the SERVICE compiles with the repository typescript configuration
# (same emission as `nest build`), then the runtime tree is assembled
# ---------------------------------------------------------------------------
FROM build-base AS build
ARG SERVICE
RUN npx tsc -p "apps/$SERVICE/tsconfig.app.json"

# Assemble the runtime tree:
#   /out/*                       the service's compiled src (main.js at top;
#                                the compiled generated Prisma client is part
#                                of src/, prisma-client emits TS sources and
#                                the service build processes them)
#   /out/node_modules/@bkdash/*  the compiled libraries become plain package
#                                dirs so `import '@bkdash/…'` resolves at
#                                runtime (they are path-alias sources, not
#                                npm packages)
RUN mkdir -p /out/node_modules/@bkdash \
    && cp -R "dist/apps/$SERVICE/apps/$SERVICE/src/." /out/ \
    && for lib in $(ls dist/libs); do \
         mkdir -p "/out/node_modules/@bkdash/$lib" \
         && cp -R "dist/libs/$lib/libs/$lib/src/." "/out/node_modules/@bkdash/$lib/" \
         && node -e "\
            require('fs').writeFileSync('/out/node_modules/@bkdash/$lib/package.json', \
            JSON.stringify({ name: '@bkdash/$lib', type: 'module', main: 'index.js' }))"; \
       done \
    && find /out -type f \( -name '*.d.ts' -o -name '*.map' \) -delete \
    && node -e "require('fs').writeFileSync('/out/package.json', \
        JSON.stringify({ name: 'bkdash-$SERVICE', type: 'module', private: true }))"

# ---------------------------------------------------------------------------
# migrate-deps — the smallest dependency tree that can replay migrations and
# run the bootstrap seed: the locked Prisma CLI (a devDependency, hence not in
# the runtime image) plus `pg` for apps/*/prisma/seed.mjs. Installing into a
# minimal package.json avoids the full dev tree (and the Nest/test toolchain)
# that the old migrate stage carried. The second prune removes Prisma Studio,
# the `prisma dev` PGlite database and their dependency trees after a layout
# guard confirms the CLI version is the one the prune understands.
# ---------------------------------------------------------------------------
FROM node:24-slim AS migrate-deps
WORKDIR /migrate
COPY package.json package-lock.json /src/
COPY scripts/prune-node-modules.mjs scripts/prune-migrate-node-modules.mjs /src/scripts/
RUN --mount=type=cache,target=/root/.npm \
    node -e "\
      const fs = require('node:fs'); \
      fs.writeFileSync('/migrate/package.json', \
        JSON.stringify({ name: 'bkdash-migrate', private: true }));" \
    && PRISMA_VERSION="$(node -p \
         "require('/src/package-lock.json').packages['node_modules/prisma'].version")" \
    && PG_VERSION="$(node -p \
         "require('/src/package-lock.json').packages['node_modules/pg'].version")" \
    && npm install --no-save --package-lock=false --no-audit --no-fund \
         --fetch-retries=5 --fetch-retry-maxtimeout=60000 \
         "prisma@$PRISMA_VERSION" "pg@$PG_VERSION" \
    && node /src/scripts/prune-node-modules.mjs /migrate/node_modules \
         --providers=postgresql \
    && node /src/scripts/prune-migrate-node-modules.mjs /migrate/node_modules

# ---------------------------------------------------------------------------
# migrate — the one-shot schema job (M1.10). Prisma's CLI is a devDependency,
# so the slim runtime image cannot apply migrations; this stage keeps the
# minimal CLI tree, the committed migrations, the repository's loop script
# and the app configs. Compose runs it to completion before a service starts,
# passing every domain service explicitly:
#   node scripts/prisma-loop.mjs migrate-deploy auth inventory notification \
#     procurement production sales hr finance
# ---------------------------------------------------------------------------
FROM node:24-slim AS migrate
# Local convenience only: scripts/k8s-up.sh bakes the hash of the shared build
# inputs into the image so it can skip a rebuild when nothing relevant changed.
# CI leaves it empty.
ARG BUILD_INPUTS=""
LABEL org.bkdash.build-inputs=$BUILD_INPUTS
WORKDIR /app
COPY --from=migrate-deps /migrate/node_modules ./node_modules
COPY package.json ./
COPY scripts ./scripts
COPY prisma ./prisma
COPY apps ./apps
CMD ["node", "scripts/prisma-loop.mjs", "migrate-deploy"]

# ---------------------------------------------------------------------------
# runtime — node:24-slim, production dependencies only, /health/live by node
# ---------------------------------------------------------------------------
FROM base-runtime AS runtime
# See the migrate stage: the local k8s helper uses this label to decide whether
# the image already reflects the current Dockerfile, lockfile and prune scripts.
ARG BUILD_INPUTS=""
LABEL org.bkdash.build-inputs=$BUILD_INPUTS
COPY --from=deps-prod /deps/node_modules ./node_modules
COPY --from=build /out/ /app/
# The operational scripts a one-shot pod runs in THIS image: the monitors'
# RPC caller (scripts/ops/rpc-call.mjs, M4.9.3) needs amqplib, which only the
# runtime tree carries. Text only; the migrate image keeps the rest.
COPY --from=build /build/scripts/ops ./scripts/ops

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 CMD node -e "fetch('http://127.0.0.1:' + String(process.env.PORT ?? 3000) + '/health/live').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

USER appuser
EXPOSE 3000
CMD ["node", "main.js"]
