# The courier: carries signed actions to X Layer, keeps the orders that wait.
# Build it once the contracts are deployed, it needs deployments/196.json.
#
# It is told by its environment:
#   COURIER_KEY    private key of the wallet that pays the gas. Set it where the service runs, never here
#   ORIGINS        the sites that may call it, separated by commas
#   RPC_URL        an X Layer endpoint, optional
#   BEHIND_PROXY   1 if a proxy that sets the caller's address stands in front of it
#   PORT           optional, 3073
# The orders are kept in /data: put a volume there, or they are gone with the next release.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY kit ./kit
COPY courier ./courier
COPY deployments ./deployments
ENV NODE_ENV=production HOST=0.0.0.0 DATA_DIR=/data CONTRACTS=/app/deployments/196.json
RUN mkdir -p /data && chown node:node /data
HEALTHCHECK --interval=60s --timeout=10s --start-period=20s CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT ?? 3073}/v1/status`).then(({ ok }) => process.exit(ok ? 0 : 1), () => process.exit(1))"]
# A volume usually belongs to root when it is mounted. It is handed over first, and the service itself never runs as root.
CMD ["sh", "-c", "if [ \"$(id -u)\" = 0 ]; then chown -R node:node /data; exec setpriv --reuid=node --regid=node --init-groups node --no-warnings courier/src/main.ts; fi; exec node --no-warnings courier/src/main.ts"]
