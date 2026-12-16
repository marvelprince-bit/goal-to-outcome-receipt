import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({
  root: '/home/claude/outcome-receipt/forge-app/static/frontend',
  base: './',
  plugins: [react()],
  resolve: { alias: { '@forge/bridge': '/tmp/harness/bridge-stub.js' } },
  build: { outDir: '/tmp/harness/dist', emptyOutDir: true },
});
