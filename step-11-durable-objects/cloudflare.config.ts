import { bindings, defineConfig, exports } from "cf/config";

const localHyperdriveUrl =
	process.env.HYPERDRIVE_LOCAL_URL?.trim() ||
	"postgresql://postgres:postgres@127.0.0.1:5432/step11_shared_local";

const localEnterpriseHyperdriveUrl =
	process.env.HYPERDRIVE_ENTERPRISE_LOCAL_URL?.trim() ||
	"postgresql://postgres:postgres@127.0.0.1:5432/step11_enterprise_local";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-11",
		// Retained at 2026-12-21 to match installed workerd@1.20261208.1.
		compatibilityDate: "2026-12-21",
		entrypoint: "src/index.ts",
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			AUTH_DB: bindings.d1({
				id: "9b6277ad-6280-4c3e-8b77-0d2f201d944c",
			}),
			SETTINGS_KV: bindings.kv({
				id: "c800e154c52747e9b10aae10700a0fdc",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "7fd18d38dade40f68145070d7651f2b9",
				dev: { connectionString: localHyperdriveUrl },
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "6c15adc6bd434e949eca99852691ce53",
				dev: { connectionString: localEnterpriseHyperdriveUrl },
			}),
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-11",
				exportName: "UserState",
			}),
			AI: bindings.ai(),
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
		},
	},
});
