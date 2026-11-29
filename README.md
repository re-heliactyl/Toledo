# Toledo (Heliactyl Next) - Backend

The all-in-one game hosting dashboard and billing backend powered by **Skyport Panel v1** and the **skyportd** daemon.

## Structure

The workspace directory structure should look like this:

```text
├── Toledo/        # Backend server (this repository)
└── Toledo-Mono/   # React + Vite frontend
```

## Required: Skyport Panel v1 API Keys

Before running Toledo, generate two API keys in your Skyport Panel:

1. **Application API Key (`skp_a_...`)**:
   - Required permissions: `admin.*`, plus `root.manage_passwords` (for user password/email sync) and `root.manage_admins` (if promoting/demoting Skyport administrators).
2. **Client API Key (`skp_c_...`)**:
   - Generated on an administrator Skyport account with full server access (`client.*`) so Toledo can proxy file management, backups, databases, firewall rules, power actions, and `skyportd` WebSocket tokens.

Configure them in `config.toml` under `[skyport]`:

```toml
[skyport]
domain = "https://panel.yourdomain.com"
application_key = "skp_a_..."
client_key = "skp_c_..."
timeout_ms = 15000
max_retries = 2
```

> [!NOTE]
> File uploads and backup downloads are streamed directly through Toledo to Skyport Panel, so no node-side CORS allowlist is required for file transfers. Ensure each `skyportd` node is enrolled and reachable over WSS for browser console streaming.

## Prerequisites

- Node.js v20+
- `pnpm`
- Redis server (optional in development, recommended in production)
- Nginx with SSL certificate (for production reverse proxy)

## Installation

1. Install dependencies:
   ```bash
   pnpm install
   ```

2. Create the configuration file:
   ```bash
   cp example_config.toml config.toml
   ```
   Edit `config.toml` to configure your website, authentication, billing, and `[skyport]` credentials.

3. Create a `.env` file for Prisma:
   ```env
   DB_PROVIDER="sqlite"
   DATABASE_URL="file:./prisma/heliactyl.db"
   ```

4. Validate and push the Prisma schema:
   ```bash
   pnpm run prisma:generate:sqlite
   pnpm run prisma:push:sqlite
   ```

5. Build the frontend:
   ```bash
   pnpm run mono:build
   ```

6. Start Toledo:
   ```bash
   pnpm start
   ```

## Validation & Tooling

```bash
pnpm run typecheck            # Strict TypeScript check (zero errors)
pnpm run prisma:validate:sqlite
pnpm run prisma:validate:mysql
pnpm run openapi:generate     # Regenerate OpenAPI 3.1 specification
pnpm test                     # Run backend unit & Skyport migration tests
```
