import { useEffect, useState, type FormEvent } from "react";
import {
  useApp,
  useDocumentTheme,
  useHostFonts,
  useHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/react";

type CustomerOption = {
  customerId: string;
  name: string;
  city: string;
};

type ProductOption = {
  productId: string;
  sku: string;
  name: string;
  catalogPrice: number;
};

type OrderFormData = {
  organizationId: string;
  defaultDate: string;
  customers: CustomerOption[];
  products: ProductOption[];
};

type CreatedOrderResult = {
  orderId: string;
  customerName: string;
  orderDate: string;
  status: string;
  orderTotal: number;
};

type LineItemDraft = {
  productId: string;
  quantity: number;
};

function parseFormData(result: {
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
}): OrderFormData | null {
  const sc = result.structuredContent as Record<string, unknown> | undefined;
  if (sc && Array.isArray(sc.customers) && Array.isArray(sc.products)) {
    return sc as unknown as OrderFormData;
  }
  const textBlock = result.content?.find((c) => c.type === "text" && typeof c.text === "string");
  if (textBlock?.text) {
    try {
      const parsed = JSON.parse(textBlock.text) as Partial<OrderFormData>;
      if (Array.isArray(parsed.customers) && Array.isArray(parsed.products)) {
        return parsed as OrderFormData;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function parseCreatedOrder(result: {
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
}): CreatedOrderResult | null {
  const sc = result.structuredContent as Record<string, unknown> | undefined;
  if (sc && typeof sc.orderId === "string") {
    return sc as unknown as CreatedOrderResult;
  }
  const textBlock = result.content?.find((c) => c.type === "text" && typeof c.text === "string");
  if (textBlock?.text) {
    try {
      const parsed = JSON.parse(textBlock.text) as Partial<CreatedOrderResult>;
      if (typeof parsed.orderId === "string") {
        return parsed as CreatedOrderResult;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function OrderForm() {
  const [formData, setFormData] = useState<OrderFormData | null>(null);
  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState("");
  const [status, setStatus] = useState<"pending" | "paid">("pending");
  const [items, setItems] = useState<LineItemDraft[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrderResult | null>(null);

  const { app, error: connectError } = useApp({
    appInfo: { name: "Stockroom OrderForm", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (createdApp) => {
      createdApp.ontoolresult = (result) => {
        if (result.isError) {
          const msg =
            result.content?.find((c) => c.type === "text")?.text ??
            "Unable to load order form options.";
          setError(String(msg));
          return;
        }
        const parsed = parseFormData(result);
        if (parsed) {
          setError(null);
          setFormData(parsed);
          setCustomerId(parsed.customers[0]?.customerId ?? "");
          setOrderDate(parsed.defaultDate);
          setItems(
            parsed.products[0]
              ? [{ productId: parsed.products[0].productId, quantity: 1 }]
              : [],
          );
        }
      };
    },
  });

  const hostContext = app?.getHostContext();
  useHostStyleVariables(app, hostContext);
  useHostFonts(app, hostContext);
  useDocumentTheme();

  useEffect(() => {
    const insets = hostContext?.safeAreaInsets;
    if (!insets) return;
    const root = document.documentElement.style;
    root.setProperty("--safe-area-top", `${insets.top}px`);
    root.setProperty("--safe-area-right", `${insets.right}px`);
    root.setProperty("--safe-area-bottom", `${insets.bottom}px`);
    root.setProperty("--safe-area-left", `${insets.left}px`);
  }, [hostContext?.safeAreaInsets]);

  function addItemRow() {
    if (!formData?.products.length) return;
    setItems((prev) => [
      ...prev,
      { productId: formData.products[0].productId, quantity: 1 },
    ]);
  }

  function removeItemRow(index: number) {
    setItems((prev) => prev.filter((_, i) => i !== index));
  }

  function updateItem(index: number, patch: Partial<LineItemDraft>) {
    setItems((prev) =>
      prev.map((row, i) => (i === index ? { ...row, ...patch } : row)),
    );
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!app) return;
    if (!customerId) {
      setError("Select a customer before submitting.");
      return;
    }
    if (items.length === 0) {
      setError("Add at least one line item.");
      return;
    }

    setSubmitting(true);
    setError(null);
    setCreated(null);
    try {
      const result = await app.callServerTool({
        name: "create_order",
        arguments: {
          customerId,
          orderDate: orderDate || undefined,
          status,
          items: items.map((item) => ({
            productId: item.productId,
            quantity: Number(item.quantity),
          })),
        },
      });
      if (result.isError) {
        const msg =
          result.content?.find((c) => c.type === "text")?.text ??
          "Order creation failed.";
        setError(String(msg));
        return;
      }
      const order = parseCreatedOrder(result);
      if (order) {
        setCreated(order);
      } else {
        setError("Order submitted, but response could not be read.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Order creation failed.");
    } finally {
      setSubmitting(false);
    }
  }

  const productById = new Map(
    (formData?.products ?? []).map((p) => [p.productId, p]),
  );
  const estimatedTotal = items.reduce((sum, item) => {
    const product = productById.get(item.productId);
    const qty = Number.isFinite(item.quantity) ? Math.max(0, item.quantity) : 0;
    return sum + (product ? product.catalogPrice * qty : 0);
  }, 0);

  return (
    <main className="sr-widget" aria-label="Create new order">
      <header className="sr-header">
        <h1 className="sr-title">New Order</h1>
        <span className="sr-muted">
          Est. ${estimatedTotal.toFixed(2)}
        </span>
      </header>

      {(connectError || error) && (
        <div className="sr-alert sr-alert--error" role="alert">
          {error ?? connectError?.message}
        </div>
      )}

      {created && (
        <div className="sr-alert sr-alert--success" role="status">
          Created order <strong>{created.orderId}</strong> for{" "}
          {created.customerName} (${Number(created.orderTotal).toFixed(2)},{" "}
          {created.status}).
        </div>
      )}

      {!formData ? (
        <p className="sr-muted">Waiting for customer and product catalog…</p>
      ) : formData.customers.length === 0 || formData.products.length === 0 ? (
        <p className="sr-muted">
          Add at least one customer and product to your company before creating orders.
        </p>
      ) : (
        <form onSubmit={handleSubmit}>
          <div className="sr-field">
            <label htmlFor="customer">Customer</label>
            <select
              id="customer"
              value={customerId}
              onChange={(e) => setCustomerId(e.target.value)}
              required
            >
              {formData.customers.map((c) => (
                <option key={c.customerId} value={c.customerId}>
                  {c.name} ({c.city})
                </option>
              ))}
            </select>
          </div>

          <div className="sr-row">
            <div className="sr-field">
              <label htmlFor="order-date">Order date</label>
              <input
                id="order-date"
                type="date"
                value={orderDate}
                onChange={(e) => setOrderDate(e.target.value)}
              />
            </div>
            <div className="sr-field">
              <label htmlFor="order-status">Status</label>
              <select
                id="order-status"
                value={status}
                onChange={(e) =>
                  setStatus(e.target.value === "paid" ? "paid" : "pending")
                }
              >
                <option value="pending">pending</option>
                <option value="paid">paid</option>
              </select>
            </div>
          </div>

          {items.map((item, idx) => (
            <div className="sr-row" key={`${idx}-${item.productId}`}>
              <div className="sr-field">
                <label htmlFor={`product-${idx}`}>Product</label>
                <select
                  id={`product-${idx}`}
                  value={item.productId}
                  onChange={(e) => updateItem(idx, { productId: e.target.value })}
                >
                  {formData.products.map((p) => (
                    <option key={p.productId} value={p.productId}>
                      {p.sku} — {p.name} (${p.catalogPrice.toFixed(2)})
                    </option>
                  ))}
                </select>
              </div>
              <div className="sr-field sr-qty">
                <label htmlFor={`qty-${idx}`}>Qty</label>
                <input
                  id={`qty-${idx}`}
                  type="number"
                  min={1}
                  max={10000}
                  value={item.quantity}
                  onChange={(e) =>
                    updateItem(idx, {
                      quantity: Math.max(1, Number(e.target.value) || 1),
                    })
                  }
                />
              </div>
              {items.length > 1 && (
                <button
                  type="button"
                  className="sr-btn"
                  onClick={() => removeItemRow(idx)}
                  aria-label={`Remove line item ${idx + 1}`}
                >
                  Remove
                </button>
              )}
            </div>
          ))}

          <div className="sr-actions">
            <button type="button" className="sr-btn" onClick={addItemRow}>
              Add item
            </button>
            <button
              type="submit"
              className="sr-btn sr-btn--primary"
              disabled={submitting || !app}
            >
              {submitting ? "Submitting…" : "Create order"}
            </button>
          </div>
        </form>
      )}
    </main>
  );
}
