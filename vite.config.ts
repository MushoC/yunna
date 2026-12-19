import path from "node:path"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"

const apiTarget = `http://127.0.0.1:${process.env.YUNNA_PORT || 18900}`

export default defineConfig({
  base: "./",
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api/v1": {
        target: apiTarget,
        changeOrigin: true,
      },
      "/v1/traces": {
        target: apiTarget,
        changeOrigin: true,
      },
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
})
