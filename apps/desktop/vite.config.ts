import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";

const host = process.env.TAURI_DEV_HOST;
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      // 精确匹配包内样式入口，先于前缀别名
      { find: "@svc/ui/styles.css", replacement: here("../../packages/ui/src/styles/index.css") },
      { find: "@svc/core", replacement: here("../../packages/core/src") },
      { find: "@svc/ui", replacement: here("../../packages/ui/src") },
      { find: "@", replacement: here("./src") },
    ],
  },
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 5174 } : undefined,
    watch: {
      ignored: [
        "**/src-tauri/**",
        "**/vendor/**",
        "**/runtime/**",
        // 编辑器原子写产生的临时文件：watch 它们会 EBUSY 直接打挂 dev server
        "**/.package.json.*",
        "**/*.tmpdir/**",
        "**/*.tmp",
      ],
    },
  },
  build: {
    target: "chrome110",
    sourcemap: false,
    chunkSizeWarningLimit: 600,
  },
});
