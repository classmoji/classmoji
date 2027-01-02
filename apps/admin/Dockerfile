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

# Build the admin app
RUN npx turbo run admin:build

# Every package the server bundle and server.ts leave external must resolve the
# same from what the production stage copies (root node_modules, packages/) as
# it did for the build; a lockfile that nests one under apps/admin fails here.
RUN node scripts/check-server-externals.mjs apps/admin/Dockerfile


# ======================
# Production stage
# ======================
FROM node:24-alpine

WORKDIR /app

RUN apk add --no-cache openssl libc6-compat

COPY --from=build /app/node_modules ./node_modules

COPY --from=build /app/apps/admin/build ./apps/admin/build
COPY --from=build /app/apps/admin/server.ts ./apps/admin/server.ts
# The server/ directory is NOT optional: server.ts loads ./server/app.ts, and an
# image shipped without it crash-loops at boot with ERR_MODULE_NOT_FOUND while
# the deploy job still reads green. apps/pages learned this the hard way.
COPY --from=build /app/apps/admin/server ./apps/admin/server
COPY --from=build /app/apps/admin/package.json ./apps/admin/package.json
COPY --from=build /app/package.json ./
COPY --from=build /app/package-lock.json ./
COPY --from=build /app/turbo.json ./
COPY --from=build /app/packages ./packages

WORKDIR /app/apps/admin

ENV PORT=8080
ENV HOST=0.0.0.0
ENV NODE_ENV=production

# Start using Node's experimental TypeScript support
CMD ["node", "--experimental-strip-types", "server.ts"]
