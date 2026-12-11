import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-03",
		compatibilityDate: "2026-12-11",
		entrypoint: "src/index.ts",
		env: {
			NOTES: bindings.kv({
				id: "6cfce93d15404deba76fcc719f485dd2",
				dev: {
					remote: true,
				},
			}),
		},
	},
});


