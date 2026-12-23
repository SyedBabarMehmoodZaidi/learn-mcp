import { bindings, defineConfig } from "cf/config";

const localHyperdriveUrl =
	process.env.HYPERDRIVE_LOCAL_URL?.trim() ||
	"postgresql://postgres:postgres@127.0.0.1:5432/step08_shared_local";

const localEnterpriseHyperdriveUrl =
	process.env.HYPERDRIVE_ENTERPRISE_LOCAL_URL?.trim() ||
	"postgresql://postgres:postgres@127.0.0.1:5432/step08_enterprise_local";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-08",
		compatibilityDate: "2026-12-21",
		entrypoint: "src/index.ts",
		env: {
			AUTH_DB: bindings.d1({
				id: "a8fc0f01-a5b6-4cd1-b13c-989fe8160578",
			}),
			SETTINGS_KV: bindings.kv({
				id: "969020d7c7ec41f4a0ac69dfe72f7db0",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "d7b026c1ea834aedac06894729067df8",
				dev: { connectionString: localHyperdriveUrl },
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "d96500a49cff4168bcd9de99a99d167e",
				dev: { connectionString: localEnterpriseHyperdriveUrl },
			}),
			AI: bindings.ai(),
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
		},
	},
});
