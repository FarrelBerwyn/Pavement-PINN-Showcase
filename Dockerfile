# SPEC §6: web app + API (Express). Build: docker build -t pavement-pinn-app .
FROM node:22.14.0-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ENV VITE_BASE_PATH=/
RUN npx vite build \
 && npx esbuild server/index.ts --bundle --platform=node --format=cjs --packages=external --sourcemap --outfile=dist/server.cjs

FROM node:22.14.0-bookworm-slim
WORKDIR /app
# Chromium prints the audit-report PDF (server/v5/documents.ts launches it through playwright-core,
# a runtime dependency). Without it every "Buat PDF" answers DOCUMENT_FAILED.
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production PORT=3100 VITE_BASE_PATH=/ DATA_DIR=/data INFERENCE_URL=http://inference:8100 DEMO_AUTH=false PLAYWRIGHT_CHROMIUM_EXECUTABLE=/usr/bin/chromium
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY config ./config
COPY measurements ./measurements
COPY docs/v5 ./docs/v5
COPY docs/v6 ./docs/v6
COPY docs/REFERENCE_DATA_MANIFEST.json ./docs/REFERENCE_DATA_MANIFEST.json
COPY public ./public
EXPOSE 3100
CMD ["node", "dist/server.cjs"]
