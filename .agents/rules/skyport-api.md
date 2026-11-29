# Skyport Panel v1 API Integration

Rules governing all backend communication between Toledo and Skyport Panel v1 (`/api/v1/*`) as well as the `skyportd` daemon WebSocket protocol.

## When this applies

- Modifying or adding any route, handler, or background job in `Toledo/handlers/` or `Toledo/modules/` that communicates with the game server panel.
- Updating Prisma models synced with Skyport (`User`, `EggConfig`, `LocationConfig`, `NodeConfig`, `ServerSuspension`).

## Rules

- **Centralized Client Only**: ALWAYS call Skyport through `handlers/skyportRuntime.js` (`handlers/skyport.ts`). NEVER construct raw `axios` instances or call legacy Pterodactyl `/api/application/` or `/api/client/` URLs.
- **O(1) Cursor Pagination**: Skyport clamps `per_page` to `1..100`. ALWAYS use `listAll()` / `paginateCursor()` (`?pagination=cursor&per_page=100`) for full scans; NEVER pass `per_page=10000` or offset loops.
- **Integer Resource IDs**: Skyport routes bind strictly by integer ID (`{server}`, `{user}`, `{node}`, `{location}`, `{cargo}`, `{backup}`, `{database}`, `{rule}`). Accept legacy string/UUID parameters gracefully via adapters where needed, but always resolve to Skyport integer IDs before calling upstream.
- **Unified Contract Adapters**: ALWAYS normalize upstream Skyport responses through `handlers/skyportAdapters.ts` so both Skyport-native fields and backward-compatible keys remain present for web and native Swift/C# clients.
- **Safe Partial Server & Startup Updates**:
  - ALWAYS use `skyport.application.servers.updateResources()` for resource changes (`PATCH /application/servers/{id}` requires all core fields).
  - ALWAYS use `skyport.application.servers.updateStartup()` for environment updates so `startup_command_override` and `docker_image_override` are never accidentally reset to `null`.
- **Per-Server Suspension**: Skyport natively suspends users, not individual servers. ALWAYS enforce per-server suspension via `handlers/suspensions.js` (`ServerSuspension` table + `power("stop")`) and check `isServerSuspended()` before starting servers, dispatching commands, opening WebSockets, or deleting servers.
- **Password & Subuser Policies**:
  - ALWAYS generate random Skyport passwords with `generateStrongPassword()` (minimum 12 characters with mixed case, letters, digits, and symbols).
  - ALWAYS send canonical permissions from `SKYPORT_SUBUSER_PERMISSIONS` / `normalizeSkyportSubuserPermissions()` when creating or updating subusers.
- **Zero N+1 Status Polling**: Read live server `status` directly from Skyport `Server` resources (and `skyport.application.overview()` for dashboard counts); never issue per-server HTTP status calls inside list endpoints.
- **Direct Panel Proxying**: Proxy file uploads (`POST /files/upload`, max 100 MB), file downloads, and backup gzip streams (`GET /backups/{id}/download`) directly through Toledo without requiring node-side CORS allowlists.
