import { bindings, defineConfig, exports, triggers } from "cf/config";

const localHyperdriveUrl =
	process.env.HYPERDRIVE_LOCAL_URL?.trim() ||
	"postgresql://postgres:postgres@127.0.0.1:5432/step12_shared_local";

const localEnterpriseHyperdriveUrl =
	process.env.HYPERDRIVE_ENTERPRISE_LOCAL_URL?.trim() ||
	"postgresql://postgres:postgres@127.0.0.1:5432/step12_enterprise_local";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-12",
		// Retained at 2026-12-21 to match installed workerd@1.20261208.1.
		compatibilityDate: "2026-12-21",
		entrypoint: "src/index.ts",
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
		},
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-12-order-imports",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
				deadLetterQueue: "learn-mcp-step-12-order-imports-dlq",
			}),
			triggers.queue({
				name: "learn-mcp-step-12-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 1,
			}),
		],
		env: {
			// Dedicated Step 12 resource IDs (second Cloudflare account, profile step-11).
			AUTH_DB: bindings.d1({
				id: "ec9df4fb-4e02-4dcc-aeab-06582861feaa",
			}),
			SETTINGS_KV: bindings.kv({
				id: "93b146e002434df7862639420335a84f",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "1a61a7d799724218be40f770812de671",
				dev: { connectionString: localHyperdriveUrl },
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "9b157b82198649939f5fabfcaa9b8702",
				dev: { connectionString: localEnterpriseHyperdriveUrl },
			}),
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-12",
				exportName: "UserState",
			}),
			ORDER_IMPORTS_QUEUE: bindings.queue({
				name: "learn-mcp-step-12-order-imports",
			}),
			AI: bindings.ai(),
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
		},
	},
});
