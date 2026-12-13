import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["src/**/*.test.ts", "extensions/**/*.test.ts", "test/**/*.test.ts"],
		exclude: ["**/node_modules/**", ".sandbox/**"],
	},
});
