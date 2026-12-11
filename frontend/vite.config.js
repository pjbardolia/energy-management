import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      // Requests to /api/... in dev are forwarded to the cloud server's
      // nginx (port 80), exactly like the production dashboard does.  nginx
      // strips the /api prefix itself (/api/login → /login), so no rewrite
      // here.  (Port 8001 was closed to the internet in Dec 2026.)
      "/api": {
        target: "http://165.22.247.235",
        changeOrigin: true,
      },
    },
  },
});
