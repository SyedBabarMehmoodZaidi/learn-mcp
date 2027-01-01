import { useEffect, useState } from "react";
import {
  useApp,
  useDocumentTheme,
  useHostFonts,
  useHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/react";

type OrderRow = {
  orderId: string;
  orderDate: string;
  status: string;
  customerId: string;
  customerName: string;
  customerCity: string;
  lineCount: number;
  totalUnits: number;
  orderTotal: number;
};

type OrdersPage = {
  organizationId: string;
  pageSize: number;
  hasMore: boolean;
  nextCursor: string | null;
  orders: OrderRow[];
};

function parseOrdersPage(result: {
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
}): OrdersPage | null {
  const sc = result.structuredContent as Record<string, unknown> | undefined;
  if (sc && Array.isArray(sc.orders)) {
    return sc as unknown as OrdersPage;
  }
  const textBlock = result.content?.find((c) => c.type === "text" && typeof c.text === "string");
  if (textBlock?.text) {
    try {
      const parsed = JSON.parse(textBlock.text) as Partial<OrdersPage>;
      if (Array.isArray(parsed.orders)) {
        return parsed as OrdersPage;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function formatMoney(value: number): string {
  return `$${Number(value).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function OrdersTable() {
  const [page, setPage] = useState<OrdersPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { app, error: connectError } = useApp({
    appInfo: { name: "Stockroom OrdersTable", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (createdApp) => {
      createdApp.ontoolresult = (result) => {
        if (result.isError) {
          const msg =
            result.content?.find((c) => c.type === "text")?.text ??
            "Unable to load orders.";
          setError(String(msg));
          return;
        }
        const parsed = parseOrdersPage(result);
        if (parsed) {
          setError(null);
          setPage(parsed);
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

  async function loadNextPage() {
    if (!app || !page?.nextCursor) return;
    setLoading(true);
    setError(null);
    try {
      const next = await app.callServerTool({
        name: "list_orders",
        arguments: { cursor: page.nextCursor, limit: page.pageSize },
      });
      if (next.isError) {
        const msg =
          next.content?.find((c) => c.type === "text")?.text ??
          "Failed to load next page.";
        setError(String(msg));
        return;
      }
      const parsed = parseOrdersPage(next);
      if (parsed) {
        setPage(parsed);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load next page.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="sr-widget" aria-label="Orders table">
      <header className="sr-header">
        <h1 className="sr-title">Orders</h1>
        {page && (
          <span className="sr-muted">
            Showing {page.orders.length} order{page.orders.length === 1 ? "" : "s"}
          </span>
        )}
      </header>

      {(connectError || error) && (
        <div className="sr-alert sr-alert--error" role="alert">
          {error ?? connectError?.message}
        </div>
      )}

      {!page ? (
        <p className="sr-muted">Waiting for order results…</p>
      ) : page.orders.length === 0 ? (
        <p className="sr-muted">No orders matched this filter.</p>
      ) : (
        <>
          <div className="sr-table-wrap">
            <table className="sr-table">
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Date</th>
                  <th>Customer</th>
                  <th>City</th>
                  <th>Status</th>
                  <th className="sr-num">Units</th>
                  <th className="sr-num">Total</th>
                </tr>
              </thead>
              <tbody>
                {page.orders.map((order) => (
                  <tr key={order.orderId}>
                    <td>{order.orderId}</td>
                    <td>{order.orderDate}</td>
                    <td>{order.customerName}</td>
                    <td>{order.customerCity}</td>
                    <td>
                      <span className={`sr-badge sr-badge--${order.status}`}>
                        {order.status}
                      </span>
                    </td>
                    <td className="sr-num">{order.totalUnits}</td>
                    <td className="sr-num">{formatMoney(order.orderTotal)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="sr-actions">
            <span className="sr-muted">
              {page.hasMore ? "More orders available" : "End of results"}
            </span>
            {page.hasMore && page.nextCursor && (
              <button
                type="button"
                className="sr-btn sr-btn--primary"
                onClick={loadNextPage}
                disabled={loading || !app}
              >
                {loading ? "Loading…" : "Next page"}
              </button>
            )}
          </div>
        </>
      )}
    </main>
  );
}
