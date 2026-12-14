export type TenantContext = {
  userId: string;
  organizationId: string;
  role: string;
};

export type UserOrganization = {
  organizationId: string;
  role: string;
  name: string;
  slug: string;
};

export type OrganizationMemberSummary = {
  userId: string;
  name: string;
  role: string;
};

/**
 * Better Auth stores organization roles as comma-separated strings (e.g. "admin" or "owner,admin").
 * Checking individual tokens prevents whitespace or multi-role formatting differences from bypassing checks.
 */
export function hasAdminRole(role: string): boolean {
  return role
    .split(",")
    .map((entry) => entry.trim())
    .includes("admin");
}

export function tenantNotePrefix(
  context: Pick<TenantContext, "organizationId" | "userId">,
): string {
  return `org:${context.organizationId}:user:${context.userId}:note:`;
}

export function tenantNoteKey(
  context: Pick<TenantContext, "organizationId" | "userId">,
  noteId: string,
): string {
  return `${tenantNotePrefix(context)}${noteId}`;
}

export async function getMembership(
  db: D1Database,
  userId: string,
  organizationId: string,
): Promise<{ organizationId: string; role: string } | null> {
  const row = await db
    .prepare(
      `SELECT organizationId, role
       FROM member
       WHERE userId = ? AND organizationId = ?
       LIMIT 1`,
    )
    .bind(userId, organizationId)
    .first<{ organizationId: string; role: string }>();

  return row ?? null;
}

export async function getUserOrganizations(
  db: D1Database,
  userId: string,
): Promise<UserOrganization[]> {
  const result = await db
    .prepare(
      `SELECT m.organizationId, m.role, o.name, o.slug
       FROM member m
       INNER JOIN organization o ON o.id = m.organizationId
       WHERE m.userId = ?
       ORDER BY m.createdAt ASC`,
    )
    .bind(userId)
    .all<UserOrganization>();

  return result.results ?? [];
}

export async function listOrganizationMembers(
  db: D1Database,
  organizationId: string,
): Promise<OrganizationMemberSummary[]> {
  // Only expose workspace identity fields (userId, display name, role), never email or auth metadata.
  const result = await db
    .prepare(
      `SELECT m.userId, u.name, m.role
       FROM member m
       INNER JOIN user u ON u.id = m.userId
       WHERE m.organizationId = ?
       ORDER BY m.createdAt ASC`,
    )
    .bind(organizationId)
    .all<OrganizationMemberSummary>();

  return result.results ?? [];
}
