# syntax=docker/dockerfile:1
# Build on the target architecture: never copy host node_modules into the image.
FROM oven/bun:1.4.5 AS deps
WORKDIR /app
COPY package.json bun.lock ./
COPY packages ./packages
COPY apps ./apps
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.5
WORKDIR /app
COPY --from=deps /app /app
COPY skills ./skills
USER bun
ENV HOST=127.0.0.1 PORT=3136 DATA_DIR=/var/lib/openbot-zalo OPENBOT_AUTOMATION_DIR=/run/openbot/automation
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD bun -e 'process.exit((await fetch("http://127.0.0.1:"+process.env.PORT+"/health")).ok?0:1)'
CMD ["bun", "apps/server/src/index.ts"]
