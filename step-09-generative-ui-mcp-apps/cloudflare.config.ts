import { bindings, defineConfig } from "cf/config";

const localHyperdriveUrl =
	process.env.HYPERDRIVE_LOCAL_URL?.trim() ||
	"postgresql://postgres:postgres@127.0.0.1:5432/step09_shared_local";

const localEnterpriseHyperdriveUrl =
	process.env.HYPERDRIVE_ENTERPRISE_LOCAL_URL?.trim() ||
	"postgresql://postgres:postgres@127.0.0.1:5432/step09_enterprise_local";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-09",
		// Verified max compatibility date supported by the installed workerd binary.
		compatibilityDate: "2026-12-21",
		entrypoint: "src/index.ts",
		env: {
			// Dedicated Step 09 resource IDs.
			AUTH_DB: bindings.d1({
				id: "ee30f16e-9353-44a5-aff2-0a88791d50fe",
			}),
			SETTINGS_KV: bindings.kv({
				id: "f3ce5816d5084c69be44e05aae13e834",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "f444f93c728a443aba09756ecd57bd68",
				dev: { connectionString: localHyperdriveUrl },
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "8d614cd551ac48c9aebda67e5b0c55de",
				dev: { connectionString: localEnterpriseHyperdriveUrl },
			}),
			AI: bindings.ai(),
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
		},
	},
});
