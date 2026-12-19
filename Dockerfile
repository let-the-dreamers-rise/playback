# Playback remote: the A2A agent, issue-panel API and browser runner in one container.
# Base image ships Chromium and its system libraries for this Playwright version.
FROM mcr.microsoft.com/playwright:v1.63.0-noble
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/remote/package.json apps/remote/
COPY apps/forge/package.json apps/forge/
RUN npm ci --workspace=apps/remote --include-workspace-root=false
COPY tsconfig.json ./
COPY apps/remote apps/remote
COPY apps/scenarios apps/scenarios
COPY apps/demo-shop apps/demo-shop
COPY apps/site apps/site
RUN npm run --workspace=apps/remote build
ENV NODE_ENV=production PORT=7860 PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
USER pwuser
EXPOSE 7860
CMD ["node", "apps/remote/dist/index.js"]
