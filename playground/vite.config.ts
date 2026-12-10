import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// npm run dev: Vite (3100) が画面を配信し、API は playground サーバー (3101) へプロキシする。
const backend = `http://localhost:${process.env.BACKEND_PORT ?? 3101}`;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // ローカルで使う学習用ツールなので 1 バンドルのままにする
  build: { chunkSizeWarningLimit: 1024 },
  server: {
    port: 3100,
    strictPort: true,
    proxy: { '/api': backend },
  },
});
