import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Deploy rule: bind to $PORT (Railway sets it) on 0.0.0.0; the numbers are local-dev defaults only.
const railwayHost = process.env.RAILWAY_PUBLIC_DOMAIN;

export default defineConfig({
  plugins: [react()],
  server: { port: Number(process.env.PORT) || 5173, strictPort: true },
  preview: {
    port: Number(process.env.PORT) || 4173,
    strictPort: true,
    host: '0.0.0.0',
    ...(railwayHost ? { allowedHosts: [railwayHost] } : {}),
  },
});
