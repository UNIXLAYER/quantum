# One of the two services, as scripts/pack.mjs puts it together: the courier, which carries signed actions to X Layer and
# keeps the orders that wait, or the perps service. Their settings are listed at the top of courier/src/main.ts and of
# perps/server.mjs. Keys are set where the service runs, never here.
# What it writes is kept in /data: put a volume there.
FROM node:22-slim
WORKDIR /app/quantum
COPY quantum/package.json quantum/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
WORKDIR /app
COPY . .
ENV NODE_ENV=production HOST=0.0.0.0 DATA_DIR=/data CONTRACTS=/app/quantum/deployments/196.json
RUN mkdir -p /data && chown node:node /data
# A volume usually belongs to root when it is mounted. It is handed over first, and the service itself never runs as root.
CMD ["sh", "-c", "if [ \"$(id -u)\" = 0 ]; then chown -R node:node /data; exec setpriv --reuid=node --regid=node --init-groups node --no-warnings quantum/courier/src/main.ts; fi; exec node --no-warnings quantum/courier/src/main.ts"]
