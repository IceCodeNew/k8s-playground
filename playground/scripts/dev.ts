// 開発用: playground サーバー (3101) と Vite (3100) を同時に起動する。
// クラスタは docker compose up -d control-plane worker-1 worker-2 で起動しておく。
// サーバーはホストから https://127.0.0.1:6443 (kube-apiserver) と http://127.0.0.1:30080 (NodePort) に接続する。
import { spawn } from 'node:child_process';

const backendPort = process.env.BACKEND_PORT ?? '3101';
const children = [
  spawn(process.execPath, ['--watch', 'server/index.ts'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      PORT: backendPort,
      PLAYGROUND_URL: process.env.PLAYGROUND_URL ?? 'http://localhost:3100',
    },
  }),
  spawn('npx', ['vite'], { stdio: 'inherit', env: { ...process.env, BACKEND_PORT: backendPort } }),
];

const stop = () => children.forEach((c) => c.kill('SIGTERM'));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const c of children) c.on('exit', stop);
