# Build context is the project root (see docker-compose.yml) so the frontend can be bundled with the API.
FROM node:22-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app/backend

COPY backend/package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY backend/ ./
COPY frontend/ /app/frontend/

USER node
EXPOSE 3000
CMD ["node", "src/server.js"]
