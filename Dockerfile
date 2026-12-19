FROM node:20-alpine AS builder
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.core.json esbuild.config.mjs ./
COPY src ./src
RUN pnpm run build

FROM node:20-alpine
WORKDIR /workspace
COPY --from=builder /app/package.json /opt/ppl-lint/package.json
COPY --from=builder /app/dist/cli.js /opt/ppl-lint/dist/cli.js
RUN ln -s /opt/ppl-lint/dist/cli.js /usr/local/bin/ppl-lint && chmod +x /opt/ppl-lint/dist/cli.js
ENTRYPOINT ["node", "/opt/ppl-lint/dist/cli.js"]
