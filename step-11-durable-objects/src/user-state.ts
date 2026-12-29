import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

export const WRITE_RATE_LIMIT_MAX = 20;
export const WRITE_RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

const DRAFT_STORAGE_KEY = "draft";
const RATE_LIMIT_STORAGE_KEY = "rate_limit_timestamps";

export type DraftItem = {
  productId: string;
  quantity: number;
};

export type DraftOrder = {
  draftId: string;
  customerId?: string;
  orderDate?: string;
  status: "pending" | "paid";
  items: DraftItem[];
  updatedAt: string;
  expiresAt: string;
};

export type AddToDraftInput = {
  productId?: string;
  quantity?: number;
  customerId?: string;
  orderDate?: string;
  status?: "pending" | "paid";
};

export type RateLimitResult = {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  retryAtIso: string;
};

/**
 * Per-user, per-company Durable Object holding ephemeral strongly-consistent state:
 *   - A multi-call draft order cleared automatically after 24h of inactivity via Alarm.
 *   - An exact sliding-window write rate limit (20 write tool calls per minute).
 *
 * Always addressed via `tenantObjectName(context)` -> `org:<orgId>:user:<userId>`
 * from verified OAuth/D1 context, never from tool input.
 */
export class UserState extends DurableObject<Env> {
  async checkAndConsumeWriteRateLimit(): Promise<RateLimitResult> {
    const now = Date.now();
    const cutoff = now - WRITE_RATE_LIMIT_WINDOW_MS;
    const stored =
      (await this.ctx.storage.get<number[]>(RATE_LIMIT_STORAGE_KEY)) ?? [];
    const recent = stored.filter((ts) => typeof ts === "number" && ts > cutoff);

    if (recent.length >= WRITE_RATE_LIMIT_MAX) {
      const oldest = recent[0];
      const retryAtMs = oldest + WRITE_RATE_LIMIT_WINDOW_MS;
      const retryAfterSeconds = Math.max(1, Math.ceil((retryAtMs - now) / 1000));
      return {
        allowed: false,
        limit: WRITE_RATE_LIMIT_MAX,
        remaining: 0,
        retryAfterSeconds,
        retryAtIso: new Date(retryAtMs).toISOString(),
      };
    }

    recent.push(now);
    await this.ctx.storage.put(RATE_LIMIT_STORAGE_KEY, recent);

    return {
      allowed: true,
      limit: WRITE_RATE_LIMIT_MAX,
      remaining: Math.max(0, WRITE_RATE_LIMIT_MAX - recent.length),
      retryAfterSeconds: 0,
      retryAtIso: new Date(now + WRITE_RATE_LIMIT_WINDOW_MS).toISOString(),
    };
  }

  async addToDraft(input: AddToDraftInput): Promise<DraftOrder> {
    const now = Date.now();
    const existing = await this.ctx.storage.get<DraftOrder>(DRAFT_STORAGE_KEY);
    const items: DraftItem[] = existing ? existing.items.map((i) => ({ ...i })) : [];

    if (input.productId && input.quantity !== undefined) {
      const found = items.find((i) => i.productId === input.productId);
      if (found) {
        found.quantity += input.quantity;
      } else {
        items.push({ productId: input.productId, quantity: input.quantity });
      }
    }

    const expiresAtMs = now + DRAFT_TTL_MS;
    const draft: DraftOrder = {
      draftId: existing?.draftId ?? `draft-${crypto.randomUUID().slice(0, 12)}`,
      customerId: input.customerId ?? existing?.customerId,
      orderDate: input.orderDate ?? existing?.orderDate,
      status: input.status ?? existing?.status ?? "pending",
      items,
      updatedAt: new Date(now).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };

    await this.ctx.storage.put(DRAFT_STORAGE_KEY, draft);
    await this.ctx.storage.setAlarm(expiresAtMs);
    return draft;
  }

  async viewDraft(): Promise<DraftOrder | null> {
    const draft = await this.ctx.storage.get<DraftOrder>(DRAFT_STORAGE_KEY);
    if (!draft) {
      return null;
    }
    const updatedMs = Date.parse(draft.updatedAt);
    if (Number.isFinite(updatedMs) && Date.now() - updatedMs >= DRAFT_TTL_MS) {
      await this.ctx.storage.delete(DRAFT_STORAGE_KEY);
      await this.ctx.storage.deleteAlarm();
      return null;
    }
    return draft;
  }

  async clearDraft(): Promise<{ cleared: boolean }> {
    const existed = await this.ctx.storage.delete(DRAFT_STORAGE_KEY);
    await this.ctx.storage.deleteAlarm();
    return { cleared: existed };
  }

  /**
   * Durable Object alarm callback: clears inactive drafts after 24 hours.
   * If the draft was touched again before the alarm fired, reschedule.
   */
  async alarm(): Promise<void> {
    const draft = await this.ctx.storage.get<DraftOrder>(DRAFT_STORAGE_KEY);
    if (!draft) {
      return;
    }

    const updatedMs = Date.parse(draft.updatedAt);
    const expireAtMs = Number.isFinite(updatedMs) ? updatedMs + DRAFT_TTL_MS : 0;
    if (expireAtMs > Date.now()) {
      await this.ctx.storage.setAlarm(expireAtMs);
      return;
    }

    await this.ctx.storage.delete(DRAFT_STORAGE_KEY);
  }
}

export type UserStateBinding =
  | DurableObjectNamespace<UserState>
  | DurableObjectNamespace<undefined>;

export type UserStateEnv = {
  USER_STATE?: UserStateBinding;
};

/**
 * Resolves the isolated UserState Durable Object stub strictly from verified
 * tenant/user context (`org:<orgId>:user:<userId>`).
 */
export function getUserStateStub(
  env: { USER_STATE: UserStateBinding },
  context: Pick<TenantContext, "orgId" | "userId">,
): DurableObjectStub<UserState> {
  const objectName = tenantObjectName(context);
  const namespace = env.USER_STATE as unknown as DurableObjectNamespace<UserState>;
  const id = namespace.idFromName(objectName);
  return namespace.get(id);
}

/**
 * Enforces the 20 write-calls/minute per-user limit at the start of every write tool.
 * Returns null if permitted, or a clear recoverable error message telling the model when to retry.
 */
export async function enforceWriteRateLimit(
  env: UserStateEnv,
  context: Pick<TenantContext, "orgId" | "userId">,
): Promise<string | null> {
  if (!env.USER_STATE) {
    return null;
  }
  const stub = getUserStateStub({ USER_STATE: env.USER_STATE }, context);
  const result = await stub.checkAndConsumeWriteRateLimit();
  if (!result.allowed) {
    return `Rate limit exceeded: maximum ${result.limit} write tool calls per minute per user. Do not retry immediately — try again in ${result.retryAfterSeconds} second(s) (after ${result.retryAtIso}).`;
  }
  return null;
}
