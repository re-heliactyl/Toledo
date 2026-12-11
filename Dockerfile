# Stage 1: Build the backend server
FROM node:24-slim

ARG SERVER_DIR=server

RUN apt-get update && apt-get install -y git python3 make g++ openssl && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY ${SERVER_DIR}/package.json ${SERVER_DIR}/pnpm-lock.yaml* ${SERVER_DIR}/pnpm-workspace.yaml* ./
COPY ${SERVER_DIR}/prisma/ ./prisma/
COPY ${SERVER_DIR}/prisma/ ./prisma_backup/
COPY ${SERVER_DIR}/scripts/ ./scripts/

ENV PUPPETEER_SKIP_DOWNLOAD=true
RUN npm install -g pnpm@10 && pnpm install --no-frozen-lockfile

# Copy only backend source files (avoids copying host node_modules and sessions.db)
COPY ${SERVER_DIR}/app.ts ./
COPY ${SERVER_DIR}/db.ts ./
COPY ${SERVER_DIR}/tsconfig.json ./
COPY ${SERVER_DIR}/config.toml* ${SERVER_DIR}/example_config.toml* ./
COPY ${SERVER_DIR}/handlers/ ./handlers/
COPY ${SERVER_DIR}/modules/ ./modules/
COPY ${SERVER_DIR}/public/ ./public/

# Copy the pre-built frontend dist folder directly from the context
COPY frontend/dist /frontend/dist

EXPOSE 13000

CMD ["pnpm", "start"]
