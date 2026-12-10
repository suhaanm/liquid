# Liquid server image (published as ghcr.io/suhaanm/liquid).
#
#   docker run -p 4400:4400 -v liquid-data:/data \
#     -e LIQUID_IDENTITY=signed -e LIQUID_SECRET=… -e LIQUID_SESSION_SECRETS=… -e LIQUID_SETTINGS_KEY=… -e LIQUID_ADMIN_TOKEN=… \
#     -v "$PWD/liquid.config.json:/app/liquid.config.json:ro" ghcr.io/suhaanm/liquid:0.5.0
#
# It listens on port 4400, or on the PORT a platform assigns (Cloud Run, Heroku, Render, Railway, Fly.io, App Service),
# on every interface, IPv4 and IPv6. Several replicas: give them one PostgreSQL database (LIQUID_DATABASE_URL) instead
# of the /data volume.
# Then open http://<host>:4400/dashboard#token=<LIQUID_ADMIN_TOKEN>, go to Settings → AI provider and paste an
# API key. The config file is optional. See docs/deploying.md.

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY scripts ./scripts
COPY src ./src
COPY dashboard ./dashboard
RUN node scripts/build.mjs

FROM node:22-slim
LABEL org.opencontainers.image.source="https://github.com/suhaanm/liquid" \
      org.opencontainers.image.description="Liquid: let each person reshape your web app by asking" \
      org.opencontainers.image.licenses="MIT"
# tini: PID 1 that forwards signals, so `docker stop` and Kubernetes shut Liquid down gracefully.
# git: for source.repository (the agent reads the app's code) and Promote (push a branch, open a pull request).
# ripgrep: fast code search for the agent on large repositories.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini git ca-certificates ripgrep \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# No LIQUID_PORT here: it would hide the PORT a platform sets (4400 is the default anyway). "::" is every interface,
# IPv6 included (Fly.io's private network, IPv6-only clusters), and IPv4 through the same socket; where the container
# has no IPv6 at all, Liquid falls back to 0.0.0.0 by itself.
ENV NODE_ENV=production LIQUID_HOST=:: LIQUID_DATA_DIR=/data
COPY package.json package-lock.json ./
# Servers use an API key, so the Claude Code binary the Agent SDK can bundle (an optional dependency) is left out,
# and so are the framework peers the adapters work with (Next.js, React, Vue). The clients for Claude on Amazon
# Bedrock, Google Vertex AI, Microsoft Foundry and Claude Platform on AWS are included, so any cloud works as is.
ARG CLOUD_SDKS="@anthropic-ai/bedrock-sdk @anthropic-ai/vertex-sdk @anthropic-ai/foundry-sdk @anthropic-ai/aws-sdk"
RUN npm ci --omit=dev --omit=optional --omit=peer --ignore-scripts \
 && if [ -n "$CLOUD_SDKS" ]; then npm install --no-save --no-package-lock --omit=dev --omit=optional --omit=peer --ignore-scripts --no-audit --no-fund $CLOUD_SDKS; fi \
 && npm cache clean --force
COPY src ./src
COPY dashboard ./dashboard
COPY examples ./examples
COPY --from=build /app/dist ./dist
# OpenShift (and other restricted platforms) run the container as a random user in group 0: the data folder and the
# home folder (git needs one for source.repository) are writable by that group as well as by the node user.
RUN mkdir -p /data && chown node:0 /data /home/node && chmod g=u /data /home/node
ENV HOME=/home/node
USER node
VOLUME /data
EXPOSE 4400
# Readiness: started (the database answered once) and not shutting down. Database trouble later keeps it healthy
# ("degraded" in the answer; LIQUID_READY_STRICT=1 fails it instead). Liveness alone is /health.
# (LIQUID_PORT=tcp://… is what Kubernetes service links put there, not a port)
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "const e = process.env; fetch('http://127.0.0.1:' + (/^\\d+$/.test(e.LIQUID_PORT || '') ? e.LIQUID_PORT : e.PORT || e.WEBSITES_PORT || 4400) + (e.LIQUID_BASE_PATH || '') + '/ready').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/cli/index.js", "start"]
