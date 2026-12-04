import express, { type Application, type Request, type Response } from "express";
import type { Prisma, PrismaClient } from "../generated/sqlite-client/index.js";
import { validate, schemas } from "../handlers/validate.ts";
import createAuthz, {
  type AuthzDb,
  type AuthzRequest,
  type AuthzRoleRecord,
  type UserPermissionsResult,
} from "../handlers/authz.ts";
import { skyport } from "../handlers/skyportRuntime.ts";
import { PERMISSION_CATEGORIES, ALL_PERMISSION_KEYS } from "../handlers/permissions.ts";

export const HeliactylModule = {
  name: "Roles",
  version: "10.0.1",
  api_level: 4,
  target_platform: "10.0.0",
  description: "Custom roles and fine-grained permissions management",
  author: {
    name: "aachul123",
    email: "ludo@overnode.fr",
    url: "https://achul123.pages.dev/",
  },
};

type RolePermValidationResult =
  | { ok: true; validPerms: string[] }
  | { ok: false; status: number; error: string };

interface RoleCreateBody {
  name: string;
  description?: string | null;
  color?: string;
  priority?: number;
  permissions?: string[];
}

interface RoleUpdateBody {
  name?: string;
  description?: string | null;
  color?: string;
  priority?: number;
  permissions?: string[];
}

interface UserRolesUpdateBody {
  roleIds: Array<string | number>;
}

function parsePermissionsJson(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((p): p is string => typeof p === "string");
  }
  if (typeof raw !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((p): p is string => typeof p === "string")
      : [];
  } catch {
    return [];
  }
}

function validateRolePermissions(
  permissions: unknown,
  callerContext: UserPermissionsResult,
): RolePermValidationResult {
  if (!Array.isArray(permissions)) {
    return { ok: true, validPerms: [] };
  }

  for (const perm of permissions) {
    if (typeof perm !== "string" || perm.includes("*")) {
      return {
        ok: false,
        status: 403,
        error: "Wildcard permissions cannot be assigned to custom roles",
      };
    }
    if (!ALL_PERMISSION_KEYS.includes(perm)) {
      return {
        ok: false,
        status: 400,
        error: `Invalid permission key: ${perm}`,
      };
    }
  }

  const validPerms = [...new Set(permissions as string[])];
  if (!callerContext.isRootAdmin) {
    const unowned = validPerms.filter((p) => !callerContext.permissions.includes(p));
    if (unowned.length > 0) {
      return {
        ok: false,
        status: 403,
        error: "Cannot grant permissions you do not possess",
      };
    }
  }

  return { ok: true, validPerms };
}

function hasUnownedPermissions(
  perms: readonly unknown[],
  callerContext: UserPermissionsResult,
): boolean {
  if (callerContext.isRootAdmin) return false;
  return perms.some(
    (p) => typeof p !== "string" || p.includes("*") || !callerContext.permissions.includes(p),
  );
}

function isCallerRole(callerRoles: readonly AuthzRoleRecord[], roleId: string): boolean {
  return Array.isArray(callerRoles) && callerRoles.some((r) => String(r.id) === roleId);
}

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);
  const router = express.Router();

  // All endpoints require general session
  router.use(authz.requireSession);

  /**
   * GET /api/admin/permissions
   * Return canonical permission categories and metadata
   */
  router.get(
    "/admin/permissions",
    authz.requirePermission("admin.roles.manage"),
    validate(schemas.emptyPayload, "query"),
    (_req: Request, res: Response) => {
      return res.json({
        categories: PERMISSION_CATEGORIES,
        allKeys: ALL_PERMISSION_KEYS,
      });
    },
  );

  /**
   * GET /api/admin/roles
   * List all roles with user counts
   */
  router.get(
    "/admin/roles",
    authz.requirePermission("admin.roles.manage"),
    validate(schemas.emptyPayload, "query"),
    async (_req: Request, res: Response) => {
      try {
        const roles = await db.role.findMany({
          orderBy: { priority: "desc" },
          include: {
            _count: {
              select: { users: true },
            },
          },
        });

        const formatted = roles.map((r) => ({
          ...r,
          permissions: parsePermissionsJson(r.permissions),
          userCount: r._count.users,
        }));

        return res.json({
          roles: formatted,
          categories: PERMISSION_CATEGORIES,
        });
      } catch (err) {
        console.error("Error fetching roles:", err);
        return res.status(500).json({ error: "Failed to fetch roles" });
      }
    },
  );

  /**
   * POST /api/admin/roles
   * Create a new custom role
   */
  router.post(
    "/admin/roles",
    authz.requirePermission("admin.roles.manage"),
    validate(schemas.roleCreate),
    async (req: Request, res: Response) => {
      try {
        const { name, description, color, priority, permissions } = req.body as RoleCreateBody;

        if (!name || typeof name !== "string" || !name.trim()) {
          return res.status(400).json({ error: "Role name is required" });
        }

        const existing = await db.role.findUnique({ where: { name: name.trim() } });
        if (existing) {
          return res.status(400).json({ error: "A role with this name already exists" });
        }

        const callerContext = await authz.getUserPermissions(req as unknown as AuthzRequest);
        const permCheck = validateRolePermissions(permissions, callerContext);
        if (!permCheck.ok) {
          return res.status(permCheck.status).json({ error: permCheck.error });
        }
        const validPerms = permCheck.validPerms;

        const role = await db.role.create({
          data: {
            name: name.trim(),
            description: description?.trim() || null,
            color: color || "#6366f1",
            priority: typeof priority === "number" ? priority : 0,
            isSystem: false,
            permissions: JSON.stringify(validPerms),
          },
        });

        return res.status(201).json({
          ...role,
          permissions: validPerms,
          userCount: 0,
        });
      } catch (err) {
        console.error("Error creating role:", err);
        return res.status(500).json({ error: "Failed to create role" });
      }
    },
  );

  /**
   * PATCH /api/admin/roles/:id
   * Update an existing role
   */
  router.patch(
    "/admin/roles/:id",
    authz.requirePermission("admin.roles.manage"),
    validate(schemas.roleUpdate),
    async (req: Request, res: Response) => {
      try {
        const id = String(req.params.id);
        const { name, description, color, priority, permissions } = req.body as RoleUpdateBody;

        const role = await db.role.findUnique({ where: { id } });
        if (!role) {
          return res.status(404).json({ error: "Role not found" });
        }

        if (role.isSystem) {
          return res.status(400).json({ error: "System roles cannot be modified" });
        }

        const callerContext = await authz.getUserPermissions(req as unknown as AuthzRequest);
        if (!callerContext.isRootAdmin) {
          if (isCallerRole(callerContext.roles, role.id)) {
            return res
              .status(403)
              .json({ error: "You cannot modify a role assigned to your own account" });
          }
          const existingPerms = parsePermissionsJson(role.permissions);
          if (hasUnownedPermissions(existingPerms, callerContext)) {
            return res
              .status(403)
              .json({ error: "You cannot modify a role that grants permissions you do not possess" });
          }
        }

        const updateData: Prisma.RoleUpdateInput = {};

        if (name && typeof name === "string" && name.trim()) {
          const checkName = await db.role.findFirst({
            where: { name: name.trim(), id: { not: id } },
          });
          if (checkName) {
            return res.status(400).json({ error: "Another role already uses this name" });
          }
          updateData.name = name.trim();
        }

        if (description !== undefined) {
          updateData.description = description ? description.trim() : null;
        }

        if (color) {
          updateData.color = color;
        }

        if (typeof priority === "number") {
          updateData.priority = priority;
        }

        if (Array.isArray(permissions)) {
          const permCheck = validateRolePermissions(permissions, callerContext);
          if (!permCheck.ok) {
            return res.status(permCheck.status).json({ error: permCheck.error });
          }
          updateData.permissions = JSON.stringify(permCheck.validPerms);
        }

        const updated = await db.role.update({
          where: { id },
          data: updateData,
          include: {
            _count: { select: { users: true } },
          },
        });

        return res.json({
          ...updated,
          permissions: parsePermissionsJson(updated.permissions),
          userCount: updated._count.users,
        });
      } catch (err) {
        console.error("Error updating role:", err);
        return res.status(500).json({ error: "Failed to update role" });
      }
    },
  );

  /**
   * DELETE /api/admin/roles/:id
   * Delete a custom role
   */
  router.delete(
    "/admin/roles/:id",
    authz.requirePermission("admin.roles.manage"),
    validate(schemas.idParam, "params"),
    async (req: Request, res: Response) => {
      try {
        const id = String(req.params.id);

        const role = await db.role.findUnique({ where: { id } });
        if (!role) {
          return res.status(404).json({ error: "Role not found" });
        }

        if (role.isSystem) {
          return res.status(400).json({ error: "System roles cannot be deleted" });
        }

        const callerContext = await authz.getUserPermissions(req as unknown as AuthzRequest);
        if (!callerContext.isRootAdmin) {
          if (isCallerRole(callerContext.roles, role.id)) {
            return res
              .status(403)
              .json({ error: "You cannot delete a role assigned to your own account" });
          }
          const existingPerms = parsePermissionsJson(role.permissions);
          if (hasUnownedPermissions(existingPerms, callerContext)) {
            return res
              .status(403)
              .json({ error: "You cannot delete a role that grants permissions you do not possess" });
          }
        }

        await db.role.delete({ where: { id } });

        return res.json({ success: true, message: "Role deleted successfully" });
      } catch (err) {
        console.error("Error deleting role:", err);
        return res.status(500).json({ error: "Failed to delete role" });
      }
    },
  );

  /**
   * GET /api/admin/users/:id/roles
   * Fetch roles assigned to a user
   */
  router.get(
    "/admin/users/:id/roles",
    authz.requirePermission("admin.roles.manage"),
    validate(schemas.idParam, "params"),
    async (req: Request, res: Response) => {
      try {
        const id = String(req.params.id);

        const userRoles = await db.userRole.findMany({
          where: { userId: id },
          include: { role: true },
        });

        const roles = userRoles.map((ur) => ({
          ...ur.role,
          permissions: parsePermissionsJson(ur.role.permissions),
          assignedAt: ur.assignedAt,
        }));

        return res.json({ roles });
      } catch (err) {
        console.error("Error fetching user roles:", err);
        return res.status(500).json({ error: "Failed to fetch user roles" });
      }
    },
  );

  /**
   * POST /api/admin/users/:id/roles
   * Update roles assigned to a user (takes array of roleIds)
   */
  router.post(
    "/admin/users/:id/roles",
    authz.requirePermission("admin.roles.manage"),
    validate(schemas.userRolesUpdate),
    async (req: Request, res: Response) => {
      try {
        const id = String(req.params.id);
        const { roleIds } = req.body as UserRolesUpdateBody;

        if (!Array.isArray(roleIds)) {
          return res.status(400).json({ error: "roleIds must be an array" });
        }

        const user = await db.user.findUnique({
          where: { id },
          include: {
            roles: {
              include: { role: true },
            },
          },
        });
        if (!user) {
          return res.status(404).json({ error: "User not found" });
        }

        const callerContext = await authz.getUserPermissions(req as unknown as AuthzRequest);
        if (!callerContext.isRootAdmin) {
          const callerUser = authz.getSessionUser(req as unknown as AuthzRequest);
          if (callerUser && user.id === String(callerUser.id)) {
            return res.status(403).json({ error: "You cannot modify your own roles" });
          }

          if (user.skyportId) {
            try {
              const targetSkyportUser = await skyport.application.users.get(user.skyportId);
              if (targetSkyportUser?.attributes?.is_admin === true) {
                return res
                  .status(403)
                  .json({ error: "Only root admins may modify roles of a root admin" });
              }
            } catch {
              // If upstream lookup fails, fail closed if user is not resolvable as non-admin
              return res.status(403).json({ error: "Unable to verify target user admin status" });
            }
          }

          const hasPrivilegedExistingRole = (user.roles || []).some(
            (ur) =>
              ur.role.isSystem ||
              hasUnownedPermissions(parsePermissionsJson(ur.role.permissions), callerContext),
          );
          if (hasPrivilegedExistingRole) {
            return res.status(403).json({
              error: "You cannot modify roles of a user with higher-privileged or system roles",
            });
          }
        }

        const normalizedRoleIds = roleIds.map((roleId) => String(roleId));
        const validRoles =
          normalizedRoleIds.length > 0
            ? await db.role.findMany({ where: { id: { in: normalizedRoleIds } } })
            : [];

        if (!callerContext.isRootAdmin) {
          for (const r of validRoles) {
            if (r.isSystem) {
              return res.status(403).json({ error: "Only root admins may assign system roles" });
            }
            if (hasUnownedPermissions(parsePermissionsJson(r.permissions), callerContext)) {
              return res
                .status(403)
                .json({ error: "Cannot assign a role containing permissions you do not possess" });
            }
          }
        }

        // Remove existing assigned roles
        await db.userRole.deleteMany({ where: { userId: id } });

        // Add new role assignments
        if (validRoles.length > 0) {
          const userRolesData = validRoles.map((r) => ({
            userId: id,
            roleId: r.id,
          }));

          await db.userRole.createMany({
            data: userRolesData,
          });
        }

        // Return updated roles
        const updatedUserRoles = await db.userRole.findMany({
          where: { userId: id },
          include: { role: true },
        });

        const roles = updatedUserRoles.map((ur) => ({
          ...ur.role,
          permissions: parsePermissionsJson(ur.role.permissions),
          assignedAt: ur.assignedAt,
        }));

        return res.json({ success: true, roles });
      } catch (err) {
        console.error("Error setting user roles:", err);
        return res.status(500).json({ error: "Failed to update user roles" });
      }
    },
  );

  app.use("/api", router);
}

export default {
  load,
  HeliactylModule,
};
