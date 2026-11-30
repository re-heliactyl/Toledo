# Stage 1: Build the backend server
FROM node:20-slim

RUN apt-get update && apt-get install -y git python3 make g++ openssl && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY server/package.json server/pnpm-lock.yaml* server/package-lock.json* server/pnpm-workspace.yaml* ./
COPY server/prisma/ ./prisma/
COPY server/prisma/ ./prisma_backup/
COPY server/scripts/ ./scripts/

ENV PUPPETEER_SKIP_DOWNLOAD=true
RUN npm install -g pnpm@9 && pnpm install --frozen-lockfile || npm install
# Prebuilt sqlite3 binaries need a newer glibc than node:20-slim ships: compile every copy from source
RUN for dir in /app/node_modules/.pnpm/sqlite3@*/node_modules/sqlite3 /app/node_modules/sqlite3; do \
      if [ -d "$dir" ]; then (cd "$dir" && npm run rebuild) || exit 1; fi; \
    done

# Copy only backend source files (avoids copying host node_modules and sessions.db)
COPY server/app.js ./
COPY server/db.js ./
COPY server/config.toml* server/example_config.toml* ./
COPY server/handlers/ ./handlers/
COPY server/modules/ ./modules/
COPY server/public/ ./public/

# Copy the pre-built frontend dist folder directly from the context
COPY frontend/dist /frontend/dist

EXPOSE 17000

CMD ["pnpm", "start"]
