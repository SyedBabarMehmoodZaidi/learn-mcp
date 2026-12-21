import { bindings, defineConfig } from "cf/config";

const localHyperdriveUrl =
	process.env.HYPERDRIVE_LOCAL_URL?.trim() ||
	"postgresql://postgres:postgres@127.0.0.1:5432/step06_local";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-06",
		compatibilityDate: "2026-12-15",
		entrypoint: "src/index.ts",
		env: {
			// Replace placeholders after creating Step 06 D1 & Hyperdrive resources in Phase 4/5.
			AUTH_DB: bindings.d1({ id: "521923b4-549e-4710-9810-27b3352c1f62" }),
			HYPERDRIVE: bindings.hyperdrive({
				id: "b05d7b298023493b905451ee012ae991",
				dev: { connectionString: localHyperdriveUrl },
			}),
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
		},
	},
});

