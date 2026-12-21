FROM rustfs/rustfs:1.0.7 AS rustfs

FROM oven/bun:1.4.5-alpine AS bun

FROM bun AS workspace
WORKDIR /app
COPY package.json bun.lock ./
COPY apps/web/package.json apps/web/

FROM workspace AS dependencies
RUN bun install --frozen-lockfile --filter @x-printer/web --production --omit=optional --omit=peer \
    && find node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' \) -delete

FROM workspace AS build
RUN bun install --frozen-lockfile --filter @x-printer/web
COPY apps/web/ apps/web/
RUN bun run build

FROM bun AS runtime
RUN apk add --no-cache bash curl postgresql17 postgresql17-client su-exec tini \
    && addgroup -S -g 10001 rustfs \
    && adduser -S -D -H -u 10001 -G rustfs rustfs
COPY --from=rustfs /usr/bin/rustfs /usr/bin/rustfs
COPY --chmod=755 deploy/start.sh deploy/bucket.sh /usr/local/bin/
RUN sed -i 's/\r$//' /usr/local/bin/start.sh /usr/local/bin/bucket.sh
ENV NODE_ENV=production PORT=3000 S3_REGION=us-east-1
VOLUME ["/data"]
EXPOSE 3000 9000
WORKDIR /app/apps/web
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/start.sh"]
HEALTHCHECK --interval=15s --timeout=6s --start-period=60s --retries=3 \
    CMD curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/api/health" && bucket.sh

FROM runtime AS production
COPY --from=dependencies /app/node_modules /app/node_modules
COPY --from=dependencies /app/apps/web/ ./
COPY --from=build /app/apps/web/dist/ dist/
COPY apps/web/server/ server/
COPY apps/web/drizzle/ drizzle/
COPY apps/web/server.ts apps/web/domain.ts ./
