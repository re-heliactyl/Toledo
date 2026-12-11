# Stage 1: Build the backend server
FROM node:24-slim

RUN apt-get update && apt-get install -y git python3 make g++ openssl && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY server-toledo/package.json server-toledo/pnpm-lock.yaml server-toledo/pnpm-workspace.yaml* ./
COPY server-toledo/prisma/ ./prisma/
COPY server-toledo/prisma/ ./prisma_backup/
COPY server-toledo/scripts/ ./scripts/

ENV PUPPETEER_SKIP_DOWNLOAD=true
RUN npm install -g pnpm@9 && pnpm install --frozen-lockfile

# Copy only backend source files (avoids copying host node_modules and sessions.db)
COPY server-toledo/app.ts ./
COPY server-toledo/db.ts ./
COPY server-toledo/tsconfig.json ./
COPY server-toledo/config.toml* server-toledo/example_config.toml* ./
COPY server-toledo/handlers/ ./handlers/
COPY server-toledo/modules/ ./modules/
COPY server-toledo/public/ ./public/

# Copy the pre-built frontend dist folder directly from the context
COPY frontend/dist /frontend/dist

EXPOSE 17000

CMD ["pnpm", "start"]
