# syntax=docker/dockerfile:1
FROM node:24-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npx tsc -p tsconfig.build.json && npm prune --omit=dev

FROM ubuntu:26.04
ENV DEBIAN_FRONTEND=noninteractive NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates tini tzdata openssh-client restic postgresql-18 postgresql-client-18 \
      ocrmypdf tesseract-ocr-ces tesseract-ocr-eng tesseract-ocr-osd poppler-utils libheif-examples \
    && rm -rf /var/lib/apt/lists/* \
    # Same user ID as in the official PostgreSQL image, so both can read the archived journal.
    && usermod -u 999 postgres && groupmod -g 999 postgres \
    && mkdir -p /data /backup /control /config && chown 999:999 /data /backup /control
COPY --from=build /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
USER 999:999
EXPOSE 8080
ENTRYPOINT ["tini", "--"]
CMD ["node", "dist/server.js"]
