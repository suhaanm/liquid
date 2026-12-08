# Liquid server image (published as ghcr.io/suhaanm/liquid).
#
#   docker run -p 4400:4400 -v liquid-data:/data \
#     -e LIQUID_SECRET=… -e LIQUID_SETTINGS_KEY=… -e LIQUID_ADMIN_TOKEN=… \
#     -v "$PWD/liquid.config.json:/app/liquid.config.json:ro" ghcr.io/suhaanm/liquid
#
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
WORKDIR /app
ENV NODE_ENV=production LIQUID_HOST=0.0.0.0 LIQUID_PORT=4400 LIQUID_DATA_DIR=/data
COPY package.json package-lock.json ./
# Servers use an API key, so the Claude Code binary the Agent SDK can bundle (an optional dependency) is left out,
# and so are the framework peers the adapters work with (Next.js, React, Vue).
RUN npm ci --omit=dev --omit=optional --omit=peer --ignore-scripts && npm cache clean --force
COPY src ./src
COPY dashboard ./dashboard
COPY examples ./examples
COPY --from=build /app/dist ./dist
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 4400
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:' + (process.env.LIQUID_PORT || 4400) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "src/cli/index.js", "start"]
