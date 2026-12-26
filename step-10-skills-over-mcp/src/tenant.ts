export type TenantTier = "shared" | "enterprise";

export type TenantDbBindingName = "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";

export const ALLOWED_DB_BINDINGS = new Set<TenantDbBindingName>([
  "HYPERDRIVE",
  "HYPERDRIVE_ENTERPRISE",
]);

export type TenantContext = {
  userId: string;
  orgId: string;
  /** Compatibility alias matching Step 04–06 call sites. */
  organizationId: string;
  role: string;
  tier: TenantTier;
  dbBinding: TenantDbBindingName;
};

/**
 * Envelope carried by future async work (Queues, Workflows, Tasks, Events).
 * Handlers must re-check membership and role against D1 before acting.
 */
export type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
};

export type TenantRegistryEntry = {
  orgId: string;
  tier: TenantTier;
  dbBinding: TenantDbBindingName;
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

export type PendingInvitation = {
  id: string;
  organizationId: string;
  organizationName: string;
  email: string;
  role: string;
  status: string;
  expiresAt: string;
};

function assertSafeKeySegment(segment: string, label: string): string {
  const trimmed = segment.trim();
  if (!trimmed) {
    throw new Error(`${label} cannot be empty.`);
  }
  if (/[:\s/\\]/.test(trimmed)) {
    throw new Error(`${label} contains disallowed delimiter characters.`);
  }
  return trimmed;
}

/**
 * Builds a tenant-scoped KV/cache key prefixed with `org:<orgId>:`.
 * Rejects empty segments or delimiter characters to prevent cross-tenant key injection.
 */
export function tenantKey(
  context: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  const orgId = assertSafeKeySegment(context.orgId, "orgId");
  if (parts.length === 0) {
    throw new Error("tenantKey requires at least one key segment.");
  }
  const safeParts = parts.map((part, idx) =>
    assertSafeKeySegment(part, `key segment ${idx}`),
  );
  return `org:${orgId}:${safeParts.join(":")}`;
}

/**
 * Builds a tenant-scoped Durable Object instance name.
 */
export function tenantObjectName(
  context: Pick<TenantContext, "orgId" | "userId">,
  ...parts: string[]
): string {
  const orgId = assertSafeKeySegment(context.orgId, "orgId");
  const userId = assertSafeKeySegment(context.userId, "userId");
  const base = `org:${orgId}:user:${userId}`;
  if (parts.length === 0) {
    return base;
  }
  const safeParts = parts.map((part, idx) =>
    assertSafeKeySegment(part, `object segment ${idx}`),
  );
  return `${base}:${safeParts.join(":")}`;
}

/**
 * Creates a validated TenantEnvelope for asynchronous work.
 */
export function createTenantEnvelope(
  context: Pick<TenantContext, "orgId" | "userId">,
  requestId: string = crypto.randomUUID(),
): TenantEnvelope {
  const orgId = assertSafeKeySegment(context.orgId, "orgId");
  const userId = assertSafeKeySegment(context.userId, "userId");
  const safeRequestId = requestId.trim();
  if (!safeRequestId) {
    throw new Error("requestId cannot be empty.");
  }
  return { orgId, userId, requestId: safeRequestId };
}

/**
 * Validates that a registry db_binding string belongs to the static server-side allowlist.
 */
export function isAllowedDbBinding(value: string): value is TenantDbBindingName {
  return ALLOWED_DB_BINDINGS.has(value as TenantDbBindingName);
}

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

export async function getTenantRegistryEntry(
  db: D1Database,
  orgId: string,
): Promise<TenantRegistryEntry> {
  const row = await db
    .prepare(
      `SELECT org_id, tier, db_binding
       FROM tenants
       WHERE org_id = ?
       LIMIT 1`,
    )
    .bind(orgId)
    .first<{ org_id: string; tier: string; db_binding: string }>();

  if (!row) {
    throw new Error(
      `Missing tenant registry entry for organization ${orgId}. Refusing to route unregistered organization.`,
    );
  }

  if (row.tier !== "shared" && row.tier !== "enterprise") {
    throw new Error(`Invalid tenant tier registered for organization ${orgId}.`);
  }
  if (!isAllowedDbBinding(row.db_binding)) {
    throw new Error(
      `Disallowed database binding registered for organization ${orgId}.`,
    );
  }

  return {
    orgId: row.org_id,
    tier: row.tier,
    dbBinding: row.db_binding,
  };
}

/**
 * Resolves the complete verified TenantContext once per request from D1:
 * checks live membership + current role + tenant routing tier/binding.
 */
export async function resolveTenantContext(
  db: D1Database,
  userId: string,
  organizationId: string,
): Promise<TenantContext | null> {
  const membership = await getMembership(db, userId, organizationId);
  if (!membership) {
    return null;
  }

  const registry = await getTenantRegistryEntry(db, membership.organizationId);
  return {
    userId,
    orgId: membership.organizationId,
    organizationId: membership.organizationId,
    role: membership.role,
    tier: registry.tier,
    dbBinding: registry.dbBinding,
  };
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

export async function countOrganizationAdmins(
  db: D1Database,
  organizationId: string,
): Promise<number> {
  const rows = await listOrganizationMembers(db, organizationId);
  return rows.filter((m) => hasAdminRole(m.role)).length;
}

export async function removeOrganizationMember(
  db: D1Database,
  organizationId: string,
  targetUserId: string,
): Promise<{ removed: boolean; reason?: "not_found" | "last_admin" }> {
  const existing = await getMembership(db, targetUserId, organizationId);
  if (!existing) {
    return { removed: false, reason: "not_found" };
  }

  if (hasAdminRole(existing.role)) {
    const adminCount = await countOrganizationAdmins(db, organizationId);
    if (adminCount <= 1) {
      return { removed: false, reason: "last_admin" };
    }
  }

  await db
    .prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`)
    .bind(organizationId, targetUserId)
    .run();

  return { removed: true };
}

export async function getPendingInvitation(
  db: D1Database,
  invitationId: string,
): Promise<PendingInvitation | null> {
  const row = await db
    .prepare(
      `SELECT i.id, i.organizationId, o.name AS organizationName, i.email, i.role, i.status, i.expiresAt
       FROM invitation i
       INNER JOIN organization o ON o.id = i.organizationId
       WHERE i.id = ?
       LIMIT 1`,
    )
    .bind(invitationId)
    .first<PendingInvitation>();

  return row ?? null;
}

export async function acceptInvitationForVerifiedUser(
  db: D1Database,
  invitationId: string,
  userId: string,
  verifiedEmail: string,
): Promise<
  | { accepted: true; organizationId: string; role: string }
  | { accepted: false; status: number; message: string }
> {
  const invitation = await getPendingInvitation(db, invitationId);
  if (!invitation || invitation.status !== "pending") {
    return {
      accepted: false,
      status: 404,
      message: "Invitation not found or no longer pending.",
    };
  }

  const expiresMs = Date.parse(invitation.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs < Date.now()) {
    return {
      accepted: false,
      status: 410,
      message: "This invitation has expired or has an invalid expiration date.",
    };
  }

  if (invitation.email.trim().toLowerCase() !== verifiedEmail.trim().toLowerCase()) {
    return {
      accepted: false,
      status: 403,
      message: "This invitation was issued for a different verified email address.",
    };
  }

  const role = invitation.role?.trim() || "member";
  const existing = await getMembership(db, userId, invitation.organizationId);
  const nowIso = new Date().toISOString();

  if (existing) {
    await db
      .prepare(`UPDATE invitation SET status = 'accepted' WHERE id = ?`)
      .bind(invitation.id)
      .run();
    return {
      accepted: true,
      organizationId: invitation.organizationId,
      role: existing.role,
    };
  }

  await db.batch([
    db
      .prepare(
        `INSERT INTO member (id, organizationId, userId, role, createdAt)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(crypto.randomUUID(), invitation.organizationId, userId, role, nowIso),
    db
      .prepare(`UPDATE invitation SET status = 'accepted' WHERE id = ?`)
      .bind(invitation.id),
  ]);

  return {
    accepted: true,
    organizationId: invitation.organizationId,
    role,
  };
}
