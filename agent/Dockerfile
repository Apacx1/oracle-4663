FROM node:22-slim
WORKDIR /app

# Install deps first so code changes don't bust the layer cache.
COPY package.json ./
RUN npm install --omit=dev

COPY agent.js offerings.js fulfil.js ledger.js normalize-key.mjs ./

# Secrets come from the platform's env vars, never from a baked-in .env.
# Long-lived socket connection; no HTTP port to expose.
CMD ["node", "agent.js"]
