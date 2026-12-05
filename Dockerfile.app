FROM node:22-bookworm-slim AS builder

WORKDIR /app

# 先拷贝根与各 workspace 清单，最大化利用 Docker 层缓存。
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/tui/package.json packages/tui/tsconfig.build.json ./packages/tui/
COPY packages/ai/package.json packages/ai/tsconfig.build.json ./packages/ai/
COPY packages/agent/package.json packages/agent/tsconfig.build.json ./packages/agent/
COPY packages/coding-agent/package.json packages/coding-agent/tsconfig.build.json ./packages/coding-agent/
COPY packages/lightclaw/package.json packages/lightclaw/tsconfig.build.json ./packages/lightclaw/
COPY packages/pods/package.json ./packages/pods/package.json
COPY packages/web-ui/package.json ./packages/web-ui/package.json
COPY packages/web-ui/example/package.json ./packages/web-ui/example/package.json
COPY packages/coding-agent/examples/extensions/with-deps/package.json ./packages/coding-agent/examples/extensions/with-deps/package.json
COPY packages/coding-agent/examples/extensions/custom-provider-anthropic/package.json ./packages/coding-agent/examples/extensions/custom-provider-anthropic/package.json
COPY packages/coding-agent/examples/extensions/custom-provider-gitlab-duo/package.json ./packages/coding-agent/examples/extensions/custom-provider-gitlab-duo/package.json
COPY packages/coding-agent/examples/extensions/custom-provider-qwen-cli/package.json ./packages/coding-agent/examples/extensions/custom-provider-qwen-cli/package.json
COPY packages/coding-agent/examples/extensions/sandbox/package.json ./packages/coding-agent/examples/extensions/sandbox/package.json

RUN npm ci --ignore-scripts

COPY packages/tui/src ./packages/tui/src
COPY packages/ai/src ./packages/ai/src
COPY packages/agent/src ./packages/agent/src
COPY packages/coding-agent/src ./packages/coding-agent/src
COPY packages/lightclaw/src ./packages/lightclaw/src
COPY packages/lightclaw/migrations ./packages/lightclaw/migrations

# 按内部依赖顺序构建 monorepo 包并剔除开发依赖。
RUN npm --prefix packages/tui run build \
	&& npm --prefix packages/ai run build \
	&& npm --prefix packages/agent run build \
	&& npm --prefix packages/coding-agent run build \
	&& npm --prefix packages/lightclaw run build \
	&& npm prune --omit=dev --ignore-scripts


FROM node:22-bookworm-slim AS runtime

# python3 供控制目录 fcntl.flock 实例锁与附件/容器辅助脚本使用。
RUN apt-get update \
	&& apt-get install -y --no-install-recommends python3 ca-certificates \
	&& rm -rf /var/lib/apt/lists/* \
	&& useradd --system --create-home --shell /bin/sh lightclaw

WORKDIR /app

COPY --from=builder /app/package.json /app/package.json
COPY --from=builder /app/node_modules /app/node_modules
COPY --from=builder /app/packages/tui/package.json /app/packages/tui/package.json
COPY --from=builder /app/packages/tui/dist /app/packages/tui/dist
COPY --from=builder /app/packages/ai/package.json /app/packages/ai/package.json
COPY --from=builder /app/packages/ai/dist /app/packages/ai/dist
COPY --from=builder /app/packages/agent/package.json /app/packages/agent/package.json
COPY --from=builder /app/packages/agent/dist /app/packages/agent/dist
COPY --from=builder /app/packages/coding-agent/package.json /app/packages/coding-agent/package.json
COPY --from=builder /app/packages/coding-agent/dist /app/packages/coding-agent/dist
COPY --from=builder /app/packages/lightclaw/package.json /app/packages/lightclaw/package.json
COPY --from=builder /app/packages/lightclaw/dist /app/packages/lightclaw/dist
COPY --from=builder /app/packages/lightclaw/migrations /app/packages/lightclaw/migrations

RUN mkdir -p /var/lib/lightclaw/workspace /var/lib/lightclaw/control \
	&& chown -R lightclaw:lightclaw /var/lib/lightclaw

USER lightclaw

ENV NODE_ENV=production
ENV LIGHTCLAW_TRANSPORT=http
ENV LIGHTCLAW_HTTP_HOST=0.0.0.0
ENV LIGHTCLAW_HTTP_PORT=8080
ENV LIGHTCLAW_CONTROL_DIR=/var/lib/lightclaw/control

EXPOSE 8080

HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=5 \
	CMD node -e "fetch('http://127.0.0.1:' + (process.env.LIGHTCLAW_HTTP_PORT || '8080') + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "packages/lightclaw/dist/main.js", "/var/lib/lightclaw/workspace"]
