import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      { find: "@svc/ui/styles.css", replacement: here("./packages/ui/src/styles/index.css") },
      { find: "@svc/core", replacement: here("./packages/core/src") },
      { find: "@svc/ui", replacement: here("./packages/ui/src") },
      { find: "@", replacement: here("./apps/desktop/src") },
    ],
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./vitest.setup.ts"],
    include: ["apps/**/*.test.{ts,tsx}", "packages/**/*.test.{ts,tsx}"],
  },
});
