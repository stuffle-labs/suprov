# syntax=docker/dockerfile:1
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/cli/package.json packages/cli/
COPY packages/ui/package.json packages/ui/
RUN npm ci --no-audit --no-fund
COPY packages packages
COPY scripts/check-public.mjs scripts/check-public.mjs
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    SUPROV_HOME=/data \
    SUPROV_KEYCHAIN=off \
    SUPROV_PROVIDERS_DIR=/app/providers
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules node_modules
COPY --from=build --chown=node:node /app/packages/core/package.json packages/core/package.json
COPY --from=build --chown=node:node /app/packages/core/dist packages/core/dist
COPY --from=build --chown=node:node /app/packages/cli/package.json packages/cli/package.json
COPY --from=build --chown=node:node /app/packages/cli/dist packages/cli/dist
COPY --from=build --chown=node:node /app/packages/ui/dist packages/ui/dist
COPY --chown=node:node providers providers
RUN mkdir -p /data && chown node:node /data
# The app runs with node only: drop the base image's npm/yarn/corepack (their bundled cross-spawn, tar, glob… carry
# critical/high CVEs in Trivy and are useless at runtime).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
USER node
VOLUME ["/data"]
EXPOSE 8787
# Inside the container the server must listen on all interfaces; the access token stays mandatory.
# Publish only to loopback on the host (see docker-compose.yml).
CMD ["node", "packages/cli/dist/index.js", "start", "--host", "0.0.0.0", "--port", "8787", "--ui-dir", "/app/packages/ui/dist"]
