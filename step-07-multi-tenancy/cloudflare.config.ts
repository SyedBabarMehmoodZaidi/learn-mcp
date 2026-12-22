
import { bindings, defineConfig } from "cf/config";

const localHyperdriveUrl =
	process.env.HYPERDRIVE_LOCAL_URL?.trim() ||
	"postgresql://postgres:postgres@127.0.0.1:5432/step07_shared_local";

const localEnterpriseHyperdriveUrl =
	process.env.HYPERDRIVE_ENTERPRISE_LOCAL_URL?.trim() ||
	"postgresql://postgres:postgres@127.0.0.1:5432/step07_enterprise_local";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-07",
		compatibilityDate: "2026-12-21",
		entrypoint: "src/index.ts",
		env: {
			AUTH_DB: bindings.d1({
				id: "0207b321-02bc-4cfc-9e40-82a3b6457511",
			}),
			SETTINGS_KV: bindings.kv({
				id: "6b67c628ebc44a62b213403af1804900",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "c3b064f9d96a432589414c63252ed58b",
				dev: { connectionString: localHyperdriveUrl },
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "126ce56a18cf449faf51ebca566c6a7d",
				dev: { connectionString: localEnterpriseHyperdriveUrl },
			}),
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
		},
	},
});
