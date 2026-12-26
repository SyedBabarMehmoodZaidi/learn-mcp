import { bindings, defineConfig } from "cf/config";

const localHyperdriveUrl =
        process.env.HYPERDRIVE_LOCAL_URL?.trim() ||
        "postgresql://postgres:postgres@127.0.0.1:5432/step10_shared_local";

const localEnterpriseHyperdriveUrl =
        process.env.HYPERDRIVE_ENTERPRISE_LOCAL_URL?.trim() ||
        "postgresql://postgres:postgres@127.0.0.1:5432/step10_enterprise_local";

export default defineConfig({
        worker: {
                name: "learn-mcp-step-10",
                compatibilityDate: "2026-12-21",
                entrypoint: "src/index.ts",
                env: {
                        AUTH_DB: bindings.d1({ id: "570a1282-e3db-4713-af9d-ec7cc46ff490" }),
                        SETTINGS_KV: bindings.kv({ id: "805d0871768942cd952ebde15fc6fa9f" }),
                        HYPERDRIVE: bindings.hyperdrive({
                                id: "311df8646c5047a2a2ccf41d6e8dbe09",
                                dev: { connectionString: localHyperdriveUrl },
                        }),
                        HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
                                id: "21d8336ea68f4c2f8fe5dbef9656aa4a",
                                dev: { connectionString: localEnterpriseHyperdriveUrl },
                        }),
                        AI: bindings.ai(),
                        BETTER_AUTH_SECRET: bindings.secret(),
                        BETTER_AUTH_URL: bindings.secret(),
                },
        },
});