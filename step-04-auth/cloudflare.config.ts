import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-04",
		compatibilityDate: "2026-12-12",
		entrypoint: "src/index.ts",
		env: {
			AUTH_DB: bindings.d1({ id: "fb2bf6d4-ed48-44c4-8fbd-dca5efdabe6a" }),
			NOTES: bindings.kv({
				id: "956dc9d02fa64ac88c0e81ccf9772255",
				dev: {
					remote: true,
				},
			}),
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
		},
	},
});
