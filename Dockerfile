FROM node:24.21.0-alpine

WORKDIR /usr/src/app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

# "unhealthy" in docker ps when the shards stop being connected to Discord (health.js).
# ~13 shards spawn 5.5 s apart, so give startup 5 minutes.
HEALTHCHECK --interval=60s --timeout=15s --start-period=300s --retries=3 CMD ["node", "health.js"]

CMD ["node", "start.js"]
