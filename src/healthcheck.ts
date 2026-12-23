// Used by the Docker health check. Talks to the server over loopback and accepts the
// server's own self-signed certificate, which is fine for a request that never leaves the container.
import https from 'node:https';
import http from 'node:http';

const port = Number(process.env.SPHYNX_CONTAINER_PORT ?? 941);
const useTls = true;
const client = useTls ? https : http;

const req = client.get(
  { host: '127.0.0.1', port, path: '/ready', timeout: 4000, rejectUnauthorized: false },
  (res) => {
    res.resume();
    process.exit(res.statusCode === 200 ? 0 : 1);
  },
);
req.on('timeout', () => req.destroy());
req.on('error', () => process.exit(1));
