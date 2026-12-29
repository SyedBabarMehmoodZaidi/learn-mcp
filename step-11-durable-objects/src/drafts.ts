import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  forTenant,
  sanitizePostgresErrorMessage,
  type PostgresEnv,
} from "./db";
import { RecoverableToolError, runCreateOrder } from "./sales";
import type { TenantContext } from "./tenant";
import {
  enforceWriteRateLimit,
  getUserStateStub,
  type UserState,
} from "./user-state";

export type DraftEnv = PostgresEnv & {
  USER_STATE: DurableObjectNamespace<UserState> | DurableObjectNamespace<undefined>;
};

const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must use YYYY-MM-DD format.");

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true as const,
  };
}

function successResult(text: string, structuredContent: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent,
  };
}

const DraftOrderOutputSchema = z.object({
  draftId: z.string(),
  customerId: z.string().nullable(),
  orderDate: z.string().nullable(),
  status: z.enum(["pending", "paid"]),
  items: z.array(
    z.object({
      productId: z.string(),
      quantity: z.number().int(),
    }),
  ),
  updatedAt: z.string(),
  expiresAt: z.string(),
});

export function registerDraftTools(
  server: McpServer,
  env: DraftEnv,
  context: TenantContext,
): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to Draft Order",
      description:
        "Add or update line items and optional customer/date/status on your personal draft order stored in your isolated UserState Durable Object. Drafts automatically expire after 24 hours of inactivity. Rate limited to 20 write calls per minute.",
      inputSchema: z.object({
        productId: z.string().trim().min(1).optional(),
        quantity: z.number().int().min(1).max(10000).optional(),
        customerId: z.string().trim().min(1).optional(),
        orderDate: IsoDateSchema.optional(),
        status: z.enum(["pending", "paid"]).optional(),
      }),
      outputSchema: DraftOrderOutputSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
      },
    },
    async ({ productId, quantity, customerId, orderDate, status }) => {
      const rateLimitError = await enforceWriteRateLimit(env, context);
      if (rateLimitError) {
        return errorResult(rateLimitError);
      }

      if (
        (productId !== undefined && quantity === undefined) ||
        (productId === undefined && quantity !== undefined)
      ) {
        return errorResult(
          "Provide both productId and quantity together when adding a line item.",
        );
      }

      if (
        productId === undefined &&
        customerId === undefined &&
        orderDate === undefined &&
        status === undefined
      ) {
        return errorResult(
          "Provide at least one update: productId + quantity, customerId, orderDate, or status.",
        );
      }

      const stub = getUserStateStub(env, context);
      const draft = await stub.addToDraft({
        productId,
        quantity,
        customerId,
        orderDate,
        status,
      });

      const payload = {
        draftId: draft.draftId,
        customerId: draft.customerId ?? null,
        orderDate: draft.orderDate ?? null,
        status: draft.status,
        items: draft.items,
        updatedAt: draft.updatedAt,
        expiresAt: draft.expiresAt,
      };
      return successResult(JSON.stringify(payload, null, 2), payload);
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View Draft Order",
      description:
        "Inspect your current personal draft order stored in your isolated UserState Durable Object without modifying it.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        hasDraft: z.boolean(),
        draft: DraftOrderOutputSchema.nullable(),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
      },
    },
    async () => {
      const stub = getUserStateStub(env, context);
      const draft = await stub.viewDraft();

      const payload = {
        hasDraft: Boolean(draft),
        draft: draft
          ? {
              draftId: draft.draftId,
              customerId: draft.customerId ?? null,
              orderDate: draft.orderDate ?? null,
              status: draft.status,
              items: draft.items,
              updatedAt: draft.updatedAt,
              expiresAt: draft.expiresAt,
            }
          : null,
      };
      return successResult(
        draft ? JSON.stringify(payload, null, 2) : "No active draft order.",
        payload,
      );
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear Draft Order",
      description:
        "Discard your current personal draft order from your isolated UserState Durable Object and cancel its expiry alarm. Rate limited to 20 write calls per minute.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        cleared: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        destructiveHint: true,
      },
    },
    async () => {
      const rateLimitError = await enforceWriteRateLimit(env, context);
      if (rateLimitError) {
        return errorResult(rateLimitError);
      }

      const stub = getUserStateStub(env, context);
      const result = await stub.clearDraft();
      const payload = { cleared: Boolean(result.cleared) };
      return successResult(
        payload.cleared ? "Draft order cleared." : "No active draft order to clear.",
        payload,
      );
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit Draft Order",
      description:
        "Validate your current personal draft order, save it atomically to Neon under row-level security using the existing create_order logic (idempotent by draftId), and clear the draft only after the order is saved. Rate limited to 20 write calls per minute.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        draftId: z.string(),
        orderId: z.string(),
        customerId: z.string(),
        customerName: z.string(),
        orderDate: z.string(),
        status: z.enum(["paid", "pending"]),
        orderTotal: z.number(),
        items: z.array(
          z.object({
            lineNumber: z.number().int(),
            productId: z.string(),
            productName: z.string(),
            quantity: z.number().int(),
            unitPrice: z.number(),
            lineTotal: z.number(),
          }),
        ),
        draftCleared: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        destructiveHint: false,
      },
    },
    async () => {
      const rateLimitError = await enforceWriteRateLimit(env, context);
      if (rateLimitError) {
        return errorResult(rateLimitError);
      }

      const stub = getUserStateStub(env, context);
      const draft = await stub.viewDraft();
      if (!draft) {
        return errorResult("No active draft order to submit. Use add_to_draft first.");
      }
      if (!draft.customerId) {
        return errorResult(
          "Draft is missing customerId. Call add_to_draft with customerId before submitting.",
        );
      }
      if (draft.items.length === 0) {
        return errorResult(
          "Draft has no line items. Call add_to_draft with productId and quantity before submitting.",
        );
      }

      try {
        const created = await forTenant(env, context, (client) =>
          runCreateOrder(client, context.organizationId, {
            customerId: draft.customerId!,
            orderDate: draft.orderDate,
            status: draft.status,
            items: draft.items,
            clientDraftId: draft.draftId,
          }),
        );

        // Clear the draft strictly AFTER the Neon transaction commits.
        await stub.clearDraft();

        const payload = {
          draftId: draft.draftId,
          orderId: created.orderId,
          customerId: created.customerId,
          customerName: created.customerName,
          orderDate: created.orderDate,
          status: created.status,
          orderTotal: created.orderTotal,
          items: created.items,
          draftCleared: true,
        };
        return successResult(JSON.stringify(payload, null, 2), payload);
      } catch (err) {
        if (err instanceof RecoverableToolError) {
          return errorResult(err.message);
        }
        return errorResult(
          `Unable to submit draft order (draft preserved): ${sanitizePostgresErrorMessage(err)}`,
        );
      }
    },
  );
}
