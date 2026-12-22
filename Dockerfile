FROM oven/bun:1.4.5-alpine AS build
WORKDIR /app
COPY package.json bun.lock ./
COPY apps/web/package.json apps/web/
COPY apps/api/package.json apps/api/
COPY packages/shared/package.json packages/shared/

RUN bun install --frozen-lockfile --filter @x-printer/web --filter @x-printer/api --filter @x-printer/shared
COPY tsconfig.base.json ./
COPY packages/shared/ packages/shared/
COPY apps/api/ apps/api/
COPY apps/web/ apps/web/
WORKDIR /app/apps/web
RUN bun run build && bun run build:runtime

FROM oven/bun:1.4.5-alpine AS production
WORKDIR /app/apps/web
ENV NODE_ENV=production PORT=3000
COPY --from=build /app/apps/web/dist/runtime/ ./
COPY --from=build /app/apps/web/dist/client/ dist/client/
COPY apps/api/drizzle/ drizzle/
USER bun
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=5 \
    CMD ["bun", "-e", "if (!(await fetch(`http://127.0.0.1:${process.env.PORT}/api/health`)).ok) process.exit(1)"]
CMD ["bun", "server.js"]
