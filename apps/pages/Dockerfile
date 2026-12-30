# syntax=docker/dockerfile:1.7
# ======================
# Build stage
# ======================
FROM node:24-alpine AS build

WORKDIR /app

ENV NODE_OPTIONS="--max-old-space-size=2048"

# One npm everywhere, the packageManager one (10.9.9), as in CI and the
# lockfile check. Node 24 bundles npm 11, which writes `libc` fields into
# lockfile entries it re-resolves and warns about dependency install scripts.
RUN npm install -g npm@10.9.9 --no-audit --no-fund --cache=/tmp/npm-self-cache \
    && rm -rf /tmp/npm-self-cache

# Manifests only, so the npm ci layer stays cached until deps actually change.
COPY package.json package-lock.json .npmrc ./
COPY apps/admin/package.json apps/admin/
COPY apps/collab/package.json apps/collab/
COPY apps/ai-agent/package.jso[n] apps/ai-agent/
COPY apps/content/package.json apps/content/
COPY apps/errors/package.json apps/errors/
COPY apps/hook-station/package.json apps/hook-station/
COPY apps/mcp/package.json apps/mcp/
COPY apps/pages/package.json apps/pages/
COPY apps/site/package.json apps/site/
COPY apps/slides/package.json apps/slides/
COPY apps/webapp/package.json apps/webapp/
COPY packages/auth/package.json packages/auth/
COPY packages/collab/package.json packages/collab/
COPY packages/content/package.json packages/content/
COPY packages/content-signing/package.json packages/content-signing/
COPY packages/database/package.json packages/database/
COPY packages/page-html/package.json packages/page-html/
COPY packages/page-schema/package.json packages/page-schema/
COPY packages/services/package.json packages/services/
COPY packages/tasks/package.json packages/tasks/
COPY packages/ui-components/package.json packages/ui-components/
COPY packages/utils/package.json packages/utils/
COPY packages/workers/package.json packages/workers/
# Optional: the brackets let an empty submodule match nothing.
COPY vendo[r]/mojishell/packages/contract/package.json vendor/mojishell/packages/contract/
COPY vendo[r]/mojishell/packages/core/package.json vendor/mojishell/packages/core/
COPY vendo[r]/mojishell/packages/react/package.json vendor/mojishell/packages/react/

# Keep the Docker install layer cached, but use a fresh npm download cache on
# a cache miss. Unpacking the populated cache exhausted the 4 GB build host.
RUN NODE_OPTIONS=--max-old-space-size=1024 npm ci --legacy-peer-deps --no-audit --no-fund \
    --maxsockets=5 --cache=/tmp/npm-ci-cache \
    && rm -rf /tmp/npm-ci-cache

# Generate Prisma client at build time
COPY packages/database/schema.prisma packages/database/
# Only the Node client (`client`); `workerClient` is for Cloudflare Workers builds.
RUN ./node_modules/.bin/prisma generate --schema packages/database/schema.prisma --generator client
# turbo's db:ensure would regenerate both clients (the Workers one too): skip it.
ENV DB_ENSURE=off

COPY . .

# 1 (the deploy jobs) fails the build when vendor/mojishell is empty; unset
# builds the image without code exercises (scripts/compile-mojishell.mjs).
ARG REQUIRE_MOJISHELL
ENV REQUIRE_MOJISHELL=${REQUIRE_MOJISHELL}

# Build the pages app. With the SENTRY_AUTH_TOKEN build secret (CI deploys) the
# build uploads its source maps to Sentry and deletes them; without it (or
# empty) the build is unchanged. A secret mount never lands in an image layer.
RUN --mount=type=secret,id=SENTRY_AUTH_TOKEN \
    if [ -s /run/secrets/SENTRY_AUTH_TOKEN ]; then \
      export SENTRY_AUTH_TOKEN="$(cat /run/secrets/SENTRY_AUTH_TOKEN)"; \
    fi; \
    npx turbo run pages:build

# Every package the server bundle and server.ts leave external must resolve the
# same from what the production stage copies (root node_modules, packages/) as
# it did for the build; a lockfile that nests one under apps/pages fails here.
RUN node scripts/check-server-externals.mjs apps/pages/Dockerfile

# The server renders no page HTML: jsdom and BlockNote's server editor
# (`@blocknote/server-util`, `@classmoji/page-html`) are for tests, Trigger
# tasks and scripts only. Reads the imports in the built server, so a transitive import
# fails too (the source maps are gone here when SENTRY_AUTH_TOKEN was set).
RUN node scripts/check-no-dom-runtime.mjs apps/pages


# ======================
# Production stage
# ======================
FROM node:24-alpine

WORKDIR /app

RUN apk add --no-cache openssl libc6-compat

COPY --from=build /app/node_modules ./node_modules

COPY --from=build /app/apps/pages/build ./apps/pages/build
COPY --from=build /app/apps/pages/server.ts ./apps/pages/server.ts
# server.ts imports from server/ (the site-host middleware) — skipping this
# directory crash-loops the app at boot with ERR_MODULE_NOT_FOUND.
COPY --from=build /app/apps/pages/server ./apps/pages/server
COPY --from=build /app/apps/pages/package.json ./apps/pages/package.json
COPY --from=build /app/package.json ./
COPY --from=build /app/package-lock.json ./
COPY --from=build /app/turbo.json ./
COPY --from=build /app/packages ./packages

WORKDIR /app/apps/pages

ENV PORT=8080
ENV HOST=0.0.0.0
ENV NODE_ENV=production

# Start using Node's experimental TypeScript support
CMD ["node", "--experimental-strip-types", "server.ts"]
