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

## Monetization Setup (Adsterra, LootLabs & Anti-AdBlock)

Monetization is **disabled by default** (`[ads].enabled = false` in `example_config.toml`). To enable it safely:

1. **Adsterra (`[ads.adsterra.slots.*]` in `config.toml`)**:
   - Create only **Banner** (`728x90` / `320x50`) and **Native Banner** units in Adsterra (request the **Clean / No Adult / No Software Alerts** filter from Adsterra support before going live).
   - Paste each unit's `script_url` and `container_id` (for native units) or `at_options_key` (for banners) into the corresponding `[ads.adsterra.slots.<slot>]` block.
   - Optionally set `[ads.adsterra].frame_url` to a dedicated cookie-free HTTPS origin (e.g. `https://ads.your-domain.tld` serving an isolated ad-frame HTML page with `Content-Security-Policy: frame-ancestors https://your-dashboard.tld;`) so Adsterra scripts can run in their own cross-origin sandboxed frame (`allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox`) without accessing the dashboard DOM or cookies. When empty, Toledo falls back to an opaque-origin `srcdoc` iframe (`sandbox="allow-scripts"`).
   - Only `vitrine_footer`, `afk_banner`, `afk_native`, `dashboard_store_bottom`, and `sidebar_desktop` are rendered; console, file manager, plugins, auth, billing, and tickets never load ads.

2. **LootLabs (`.env` + `[ads.lootlabs]` in `config.toml`)**:
   - Set `LOOTLABS_API_TOKEN` and a strong random `LOOTLABS_POSTBACK_SECRET` in `.env` (never commit secrets into `config.toml`).
   - In the LootLabs dashboard (**Advanced → Postback API**), configure the postback URL:
     ```text
     https://your-domain.tld/api/ads/lootlabs/callback?secret=YOUR_POSTBACK_SECRET&click_id={CLICK_ID}&unique_id={UNIQUE_ID}&ip={IP}
     ```
   - Keeping `&ip={IP}` is required by default (`require_postback_ip = true`) so bypass servers completing tasks from another IP are rejected immediately. Together with `min_completion_seconds` (default `20`), `require_return_ip_match = true`, dual-stack IPv6 `/64` matching, and one-shot `unique_id` checks, sessions bypassed via third-party resolver sites are rejected without crediting coins or server time.
   - For additional protection against URL decryption/resolving, you can also configure `redirect_link_url` to use LootLabs' AES-256 Redirect API (`url_encryptor`).
   - The query-secret form is retained for LootLabs compatibility. Toledo redacts sensitive query values (`secret`, `sig`, `token`, `puid`, `unique_id`, `subid`, `click_id`, `ip`, `lootlabs_session`) from application request logs, but browsers, CDNs, and reverse proxies may still record them. Prefer HMAC or header authentication when supported by your LootLabs configuration, and redact sensitive parameters in upstream logs.
   - Set `callback_base_url` (or `[website].domain`), `reward_coins`, `daily_limit`, and `cooldown_minutes` in `[ads.lootlabs]`.

3. **Exemptions (`[ads.exemptions]` in `config.toml`)**:
   - Active `god_pack`, `upgraded_pack`, and `auto_renew` subscribers (`UserPack` table), configured roles (`admin`, `staff`), and `exempt_user_ids` receive `adFree: true` and bypass all ads and Anti-AdBlock checks automatically.
   - Once configured, set `[ads].enabled = true`.
