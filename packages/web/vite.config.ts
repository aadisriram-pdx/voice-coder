import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Deploy rule: bind to $PORT (Railway sets it) on 0.0.0.0; the numbers are local-dev defaults only.
const railwayHost = process.env.RAILWAY_PUBLIC_DOMAIN;

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.PORT) || 5173,
    strictPort: true,
    // Dev only: the web host (npm start -w @voice-coder/web-host) handles /api; it points the app at the agent server.
    proxy: { '/api': { target: process.env.VC_SERVER_URL || 'http://localhost:8787' } },
  },
  preview: {
    port: Number(process.env.PORT) || 4173,
    strictPort: true,
    host: '0.0.0.0',
    ...(railwayHost ? { allowedHosts: [railwayHost] } : {}),
  },
});
