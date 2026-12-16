# syntax=docker/dockerfile:1
# Everything the server needs is inside the image. It never downloads anything while it runs.
FROM node:24-slim AS build
WORKDIR /app
RUN npm install -g pnpm@10.34.10
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY nifi-analyzer/package.json nifi-analyzer/
RUN pnpm install --frozen-lockfile
COPY . .
# "deploy" puts the program and the packages it needs, with the analyzer as one of them, into one folder.
RUN pnpm build && pnpm --filter nifi-mcp deploy --prod --legacy /out

FROM node:24-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3001 DATA_DIR=/data
WORKDIR /app
COPY --from=build /out ./
# Lets an AI client that can only start programs use: docker exec -i <container> nifi-mcp
# It runs the same server in its own process, with the settings of the container.
RUN chmod +x dist/app/mcp/stdio.js \
	&& ln -s /app/dist/app/mcp/stdio.js /usr/local/bin/nifi-mcp \
	&& mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
	CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/health`).then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/app/server/index.js"]
