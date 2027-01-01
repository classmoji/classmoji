# syntax=docker/dockerfile:1.7
# ======================
# Build stage
# ======================
FROM node:24-alpine AS build

WORKDIR /app

# Build host only (4 GB): this stage's ENV does not reach the runtime image.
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

COPY . .

# The tools check code exercises with Mojishell's validator, so this server
# does not start without it: an empty vendor/mojishell always fails the build.
RUN REQUIRE_MOJISHELL=1 node scripts/compile-mojishell.mjs


# ======================
# Production stage
# ======================
FROM node:24-alpine

WORKDIR /app

RUN apk add --no-cache openssl libc6-compat

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/package-lock.json ./
COPY --from=build /app/turbo.json ./
COPY --from=build /app/packages ./packages
COPY --from=build /app/apps/mcp ./apps/mcp
# node_modules/@mojishell/contract links here. The build fails, not the
# server's start, if the link and the compiled package do not resolve. It has
# no dependencies; its node_modules holds only what Mojishell's tests need.
COPY --from=build /app/vendor/mojishell/packages/contract/package.json ./vendor/mojishell/packages/contract/
COPY --from=build /app/vendor/mojishell/packages/contract/dist ./vendor/mojishell/packages/contract/dist
RUN node -e "import('@mojishell/contract/authoring').catch(e => { console.error(e); process.exit(1); })"

# S8: ENABLE_TEST_LOGIN must NEVER be set in deploy config — the dev
# token-mint endpoint is double-gated on NODE_ENV=development AND
# ENABLE_TEST_LOGIN=true, and CI (mcp-devmint-guard) enforces its absence here.
ENV MCP_PORT=8100
ENV NODE_ENV=production
# The VM has 512 MB (fly.toml): keep the heap well inside it, leaving room
# for buffers and the rest of the process. The render caches are byte-capped
# (≤ 64 MB of images) to fit.
ENV NODE_OPTIONS="--max-old-space-size=384"

CMD ["node", "--experimental-strip-types", "apps/mcp/src/index.ts"]
