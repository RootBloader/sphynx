import { BlockList, isIP } from 'node:net';
import { request } from 'node:https';
import { resolve4 } from 'node:dns/promises';
import { Readable } from 'node:stream';

const blocked = new BlockList();
for (const subnet of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
  '168.63.129.16/32',
]) {
  const [address, bits] = subnet.split('/');
  blocked.addSubnet(address!, Number(bits));
}

// HTTPS GET only. Connect to the validated address directly while preserving TLS SNI and Host.
// Restrict configurable integrations to public IPv4. No proxies, redirects or second DNS lookup.
export const providerFetch: typeof fetch = async (input, init) => {
  const u = new URL(input instanceof Request ? input.url : input);
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    u.hostname.startsWith('[') ||
    (init?.method && init.method !== 'GET')
  )
    throw Error('Invalid request');
  const signal = init?.signal ?? AbortSignal.timeout(6000);
  signal.throwIfAborted();
  const ips = isIP(u.hostname)
    ? [u.hostname]
    : await Promise.race([
        resolve4(u.hostname),
        new Promise<never>((_, reject) =>
          signal.addEventListener('abort', () => reject(Error('Cancelled')), { once: true }),
        ),
      ]);
  signal.throwIfAborted();
  if (!ips.length || ips.some((ip) => isIP(ip) !== 4 || blocked.check(ip))) throw Error('Address unavailable');
  const headers = new Headers(init?.headers);
  headers.set('host', u.host);
  headers.set('accept-encoding', 'identity');
  return new Promise<Response>((resolve, reject) => {
    const req = request(
      {
        hostname: ips[0],
        port: u.port || 443,
        servername: isIP(u.hostname) ? '' : u.hostname,
        headers: Object.fromEntries(headers.entries()),
        path: u.pathname + u.search,
        agent: false,
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 502;
        const h = new Headers();
        for (const name of ['content-type', 'retry-after', 'content-length']) {
          const value = res.headers[name];
          if (typeof value === 'string') h.set(name, value);
        }
        if ([204, 205, 304].includes(status)) {
          res.destroy();
          resolve(new Response(null, { status, headers: h }));
          return;
        }
        resolve(new Response(Readable.toWeb(res) as ReadableStream, { status, headers: h }));
      },
    );
    req.on('error', reject);
    req.end();
  });
};
