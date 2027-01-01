import { useEffect, useState } from "react";
import {
  useApp,
  useDocumentTheme,
  useHostFonts,
  useHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/react";

type SummaryRow = {
  key: string;
  label: string;
  orderCount: number;
  totalUnits: number;
  revenue: number;
};

type SalesSummary = {
  organizationId: string;
  groupBy: "month" | "product" | "customer";
  status: string;
  totals: {
    orderCount: number;
    totalUnits: number;
    totalRevenue: number;
  };
  rows: SummaryRow[];
};

function parseSummary(result: {
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
}): SalesSummary | null {
  const sc = result.structuredContent as Record<string, unknown> | undefined;
  if (sc && Array.isArray(sc.rows) && sc.totals) {
    return sc as unknown as SalesSummary;
  }
  const textBlock = result.content?.find((c) => c.type === "text" && typeof c.text === "string");
  if (textBlock?.text) {
    try {
      const parsed = JSON.parse(textBlock.text) as Partial<SalesSummary>;
      if (Array.isArray(parsed.rows) && parsed.totals) {
        return parsed as SalesSummary;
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

export function SalesChart() {
  const [summary, setSummary] = useState<SalesSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { app, error: connectError } = useApp({
    appInfo: { name: "Stockroom SalesChart", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (createdApp) => {
      createdApp.ontoolresult = (result) => {
        if (result.isError) {
          const msg =
            result.content?.find((c) => c.type === "text")?.text ??
            "Unable to load sales summary.";
          setError(String(msg));
          return;
        }
        const parsed = parseSummary(result);
        if (parsed) {
          setError(null);
          setSummary(parsed);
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

  async function switchGroup(groupBy: "month" | "product" | "customer") {
    if (!app || !summary) return;
    setLoading(true);
    setError(null);
    try {
      const next = await app.callServerTool({
        name: "get_sales_summary",
        arguments: { groupBy, status: summary.status },
      });
      if (next.isError) {
        const msg =
          next.content?.find((c) => c.type === "text")?.text ??
          "Unable to refresh summary.";
        setError(String(msg));
        return;
      }
      const parsed = parseSummary(next);
      if (parsed) {
        setSummary(parsed);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to refresh summary.");
    } finally {
      setLoading(false);
    }
  }

  const maxRevenue = Math.max(
    1,
    ...(summary?.rows.map((r) => r.revenue) ?? [1]),
  );

  return (
    <main className="sr-widget" aria-label="Sales summary chart">
      <header className="sr-header">
        <h1 className="sr-title">
          Sales by {summary?.groupBy ?? "…"}
        </h1>
        {summary && (
          <span className={`sr-badge sr-badge--${summary.status}`}>
            {summary.status}
          </span>
        )}
      </header>

      {(connectError || error) && (
        <div className="sr-alert sr-alert--error" role="alert">
          {error ?? connectError?.message}
        </div>
      )}

      {!summary ? (
        <p className="sr-muted">Waiting for sales summary…</p>
      ) : (
        <>
          <section className="sr-kpi-grid" aria-label="Totals">
            <div className="sr-kpi">
              <div className="sr-kpi-label">Revenue</div>
              <div className="sr-kpi-value">
                {formatMoney(summary.totals.totalRevenue)}
              </div>
            </div>
            <div className="sr-kpi">
              <div className="sr-kpi-label">Orders</div>
              <div className="sr-kpi-value">{summary.totals.orderCount}</div>
            </div>
            <div className="sr-kpi">
              <div className="sr-kpi-label">Units</div>
              <div className="sr-kpi-value">{summary.totals.totalUnits}</div>
            </div>
          </section>

          {summary.rows.length === 0 ? (
            <p className="sr-muted">No sales rows found for this filter.</p>
          ) : (
            <div className="sr-chart-list" role="list" aria-label="Revenue breakdown">
              {summary.rows.map((row) => {
                const widthPct = Math.max(2, Math.round((row.revenue / maxRevenue) * 100));
                return (
                  <div className="sr-bar-row" key={row.key} role="listitem">
                    <span className="sr-bar-label" title={row.label}>
                      {row.label}
                    </span>
                    <div
                      className="sr-bar-track"
                      role="img"
                      aria-label={`${row.label}: ${formatMoney(row.revenue)}, ${row.orderCount} orders`}
                    >
                      <div className="sr-bar-fill" style={{ width: `${widthPct}%` }} />
                    </div>
                    <span className="sr-num">{formatMoney(row.revenue)}</span>
                  </div>
                );
              })}
            </div>
          )}

          <div className="sr-actions" role="group" aria-label="Group sales by">
            <span className="sr-muted">Group by:</span>
            <div style={{ display: "flex", gap: "6px" }}>
              {(["month", "product", "customer"] as const).map((group) => (
                <button
                  key={group}
                  type="button"
                  className={`sr-btn${summary.groupBy === group ? " sr-btn--primary" : ""}`}
                  onClick={() => switchGroup(group)}
                  disabled={loading || !app}
                >
                  {group}
                </button>
              ))}
            </div>
          </div>
        </>
      )}
    </main>
  );
}
