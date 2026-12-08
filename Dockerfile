# syntax=docker/dockerfile:1

# ---- build stage: compile the SPA ----
FROM node:22-alpine AS build
WORKDIR /app

# enable pnpm via corepack
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm build

# ---- runtime stage: sidecar + static assets ----
FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    ACPVIEW_HOST=0.0.0.0 \
    ACPVIEW_PORT=5199

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable && pnpm install --prod --frozen-lockfile

COPY server/index.mjs server/index.mjs
COPY --from=build /app/dist dist

RUN addgroup -S acpview && adduser -S acpview -G acpview && chown -R acpview:acpview /app
USER acpview

EXPOSE 5199
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${ACPVIEW_PORT}/healthz" >/dev/null 2>&1 || exit 1

CMD ["node", "server/index.mjs"]
