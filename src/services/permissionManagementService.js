import AppError from "../utils/AppError.js";
import { describePermission, groupsInUse, PERMISSION_PRESETS, presetCodes } from "../config/permissionCatalog.js";

/**
 * Full permission matrix for the Permissions page: the catalogue (order, groups, labels in both
 * languages, descriptions, risk flags), every role with the permission ids it holds and how many
 * people have it, the starting-point presets, and the people with their roles and overrides.
 * Reads that need the catalogue are in src/config/permissionCatalog.js.
 */
export const getPermissionMatrix = async (models) => {
  const rows = await models.Permission.findAll({ raw: true });
  const permissions = rows
    .map((row) => ({ ...row, ...describePermission(row) }))
    .sort((a, b) => a.order - b.order);
  const groups = groupsInUse(new Set(permissions.map((p) => p.group)));

  const roles = await models.Role.findAll({
    include: [
      {
        model: models.Permission,
        attributes: ["permission_id", "permission_code"],
        through: { attributes: [] },
      },
    ],
    order: [["hierarchy_level", "DESC"], ["role_name", "ASC"]],
  });

  const users = await models.User.findAll({
    attributes: ["user_id", "username", "first_name", "last_name", "is_active"],
    include: [
      {
        model: models.Role,
        attributes: ["role_id", "role_name", "hierarchy_level"],
        through: { attributes: [] },
      },
    ],
    where: { is_active: true },
    order: [["first_name", "ASC"], ["username", "ASC"]],
  });

  const userCount = new Map();
  for (const u of users) for (const r of u.Roles || []) userCount.set(r.role_id, (userCount.get(r.role_id) || 0) + 1);

  const overrides = await models.UserPermissionOverride.findAll({
    include: [
      { model: models.User, attributes: ["user_id", "username"] },
      { model: models.Permission, attributes: ["permission_id", "permission_code"] },
    ],
  });

  const codes = new Set(permissions.map((p) => p.permission_code));
  const presets = PERMISSION_PRESETS.map((p) => ({
    key: p.key,
    label_en: p.en,
    label_si: p.si,
    codes: presetCodes(p).filter((c) => codes.has(c)),
  }));

  return {
    permissions,
    groups,
    presets,
    roles: roles.map((r) => ({
      ...r.toJSON(),
      is_admin: Number(r.hierarchy_level) >= 100,
      user_count: userCount.get(r.role_id) || 0,
    })),
    overrides,
    users,
  };
};

const OVERRIDE_TYPES = ["grant", "revoke"];

/**
 * Set a user-level permission override (grant or revoke).
 */
export const setUserPermissionOverride = async (
  models,
  userId,
  permissionId,
  grantType,
) => {
  if (!OVERRIDE_TYPES.includes(grantType)) throw new AppError("Override must be 'grant' or 'revoke'.", 400);
  const user = await models.User.findByPk(userId);
  if (!user) throw new AppError(`User with ID ${userId} was not found in this tenant.`, 404);

  const permission = await models.Permission.findByPk(permissionId);
  if (!permission) throw new AppError(`Permission with ID ${permissionId} does not exist. It may have been deleted.`, 404);

  // Upsert: create or update the override
  const [override, created] = await models.UserPermissionOverride.findOrCreate({
    where: { user_id: userId, permission_id: permissionId },
    defaults: { grant_type: grantType },
  });

  if (!created) {
    await override.update({ grant_type: grantType });
  }

  return override;
};

/**
 * Remove a user-level permission override (revert to role default).
 */
export const removeUserPermissionOverride = async (
  models,
  userId,
  permissionId,
) => {
  const deleted = await models.UserPermissionOverride.destroy({
    where: { user_id: userId, permission_id: permissionId },
  });

  if (deleted === 0) {
    throw new AppError("No override exists for this user and permission combination. Nothing to remove.", 404);
  }

  return true;
};

/**
 * Clone all permissions from one role to another.
 */
export const cloneRolePermissions = async (models, sourceRoleId, targetRoleId) => {
  const sourceRole = await models.Role.findByPk(sourceRoleId, {
    include: [{ model: models.Permission, through: { attributes: [] } }],
  });
  if (!sourceRole) throw new AppError(`Source role (ID: ${sourceRoleId}) was not found.`, 404);

  const targetRole = await models.Role.findByPk(targetRoleId);
  if (!targetRole) throw new AppError(`Target role (ID: ${targetRoleId}) was not found.`, 404);

  if (Number(targetRole.hierarchy_level) >= 100) {
    throw new AppError("The Administrator role always has every permission and cannot be changed.", 403);
  }

  const permissionIds = sourceRole.Permissions.map((p) => p.permission_id);
  await targetRole.setPermissions(permissionIds);

  return { cloned: permissionIds.length, from: sourceRole.role_name, to: targetRole.role_name };
};

/**
 * Compute the effective permission set for a user (role + grants - revokes).
 */
export const getUserEffectivePermissions = async (models, userId) => {
  const user = await models.User.findByPk(userId, {
    include: [
      {
        model: models.Role,
        through: { attributes: [] },
        include: [
          {
            model: models.Permission,
            attributes: ["permission_id", "permission_code", "module_name"],
            through: { attributes: [] },
          },
        ],
      },
    ],
  });

  if (!user) throw new AppError(`User with ID ${userId} was not found in this tenant.`, 404);

  // Role-based permissions
  const rolePerms = new Map();
  user.Roles?.forEach((role) => {
    role.Permissions?.forEach((perm) => {
      rolePerms.set(perm.permission_code, perm);
    });
  });

  // User overrides
  const overrides = await models.UserPermissionOverride.findAll({
    where: { user_id: userId },
    include: [
      { model: models.Permission, attributes: ["permission_id", "permission_code", "module_name"] },
    ],
  });

  const effective = new Map(rolePerms);
  for (const o of overrides) {
    const code = o.Permission?.permission_code;
    if (!code) continue;
    if (o.grant_type === "grant") {
      effective.set(code, o.Permission);
    } else if (o.grant_type === "revoke") {
      effective.delete(code);
    }
  }

  return Array.from(effective.values());
};

/**
 * Replace a person's overrides in one go (the Permissions page saves a person's draft this way).
 * `changes` is a list of { permissionId, grantType } where grantType is 'grant', 'revoke' or null
 * (follow the role: any override is removed). Everything succeeds or nothing changes.
 */
export const applyUserOverrides = async (models, userId, changes) => {
  if (!Array.isArray(changes)) throw new AppError("changes must be a list.", 400);
  for (const c of changes) {
    if (c.grantType !== null && !OVERRIDE_TYPES.includes(c.grantType)) {
      throw new AppError("Override must be 'grant', 'revoke' or null.", 400);
    }
  }
  const user = await models.User.findByPk(userId);
  if (!user) throw new AppError(`User with ID ${userId} was not found in this tenant.`, 404);

  const ids = [...new Set(changes.map((c) => Number(c.permissionId)))];
  const known = await models.Permission.findAll({ where: { permission_id: ids }, attributes: ["permission_id"] });
  if (known.length !== ids.length) throw new AppError("One of the permissions does not exist. It may have been removed.", 404);

  await models.UserPermissionOverride.sequelize.transaction(async (transaction) => {
    for (const c of changes) {
      const where = { user_id: userId, permission_id: c.permissionId };
      if (c.grantType === null) {
        await models.UserPermissionOverride.destroy({ where, transaction });
        continue;
      }
      const [row, created] = await models.UserPermissionOverride.findOrCreate({
        where,
        defaults: { grant_type: c.grantType },
        transaction,
      });
      if (!created && row.grant_type !== c.grantType) await row.update({ grant_type: c.grantType }, { transaction });
    }
  });

  return models.UserPermissionOverride.findAll({ where: { user_id: userId } });
};
