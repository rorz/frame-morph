import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const BACKEND_PORT = process.env.BACKEND_PORT ?? "8787";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      // Backend API + frame/media static serving proxied during dev.
      // ws:true on /api so the progress WebSocket (/api/ws/...) is proxied too.
      "/api": {
        target: `http://localhost:${BACKEND_PORT}`,
        changeOrigin: true,
        ws: true,
      },
      "/media": {
        target: `http://localhost:${BACKEND_PORT}`,
        changeOrigin: true,
      },
    },
  },
});
