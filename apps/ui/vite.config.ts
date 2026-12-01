import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import manifest from './package.json';

export default defineConfig({
  plugins: [react()],
  define: {
    'import.meta.env.STV_VERSION': JSON.stringify(
      process.env.STV_BUILD_VERSION || manifest.version,
    ),
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
    proxy: {
      '/api': 'http://127.0.0.1:10002',
      '/health': 'http://127.0.0.1:10002',
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    license: { fileName: 'assets/third-party-licenses.md' },
  },
});
