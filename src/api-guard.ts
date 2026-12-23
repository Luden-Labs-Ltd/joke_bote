import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { performance } from 'node:perf_hooks';

export function localDocsEnabled() {
  return (
    process.env.NODE_ENV === 'development' &&
    process.env.ENABLE_LOCAL_API_DOCS === 'true' &&
    !process.env.RAILWAY_ENVIRONMENT_ID &&
    !process.env.RAILWAY_SERVICE_ID
  );
}

// Only the Railway ingress sets the client address on public requests.
// Never use an arbitrary forwarding chain or a user-supplied account ID.
function client(req: IncomingMessage) {
  const ip = req.headers['x-real-ip'];
  if (
    process.env.RAILWAY_SERVICE_ID &&
    req.headers['x-railway-edge'] &&
    typeof ip === 'string' &&
    isIP(ip)
  )
    return ip;
  return req.socket.remoteAddress ?? 'unknown';
}

type Bucket = { tokens: number; last: number };
const codes =
  /\/(otp|send-code|request-code|resend-code|resend-login-code|forgot-password|password-reset|password\/reset|reset-password|verification-code|magic-link)(\/|$)/i;
const login =
  /\/(login|sign-in|signin|login-by-code|by-code|register|signup|sign-up|auth\/code|student\/code|teacher\/code)(\/|$)/i;

export function createGuard(now = () => performance.now()) {
  // LRU bounds memory across arbitrary addresses. One bucket per IP and class.
  const buckets = new Map<string, Bucket>();
  function take(key: string, burst: number, rate: number) {
    const time = now();
    const b = buckets.get(key) ?? { tokens: burst, last: time };
    b.tokens = Math.min(burst, b.tokens + ((time - b.last) * rate) / 1000);
    b.last = time;
    buckets.delete(key);
    // Expire idle clients incrementally, with bounded work per request.
    for (let i = 0; i < 4; i++) {
      const oldest = buckets.entries().next().value;
      if (!oldest || (buckets.size < 20000 && time - oldest[1].last < 120000)) break;
      buckets.delete(oldest[0]);
    }
    buckets.set(key, b);
    if (b.tokens < 1) return Math.ceil((1 - b.tokens) / rate);
    b.tokens--;
    return 0;
  }
  return (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '/').split('?', 1)[0] ?? '/';
    if (
      req.method === 'OPTIONS' ||
      /^\/(api\/)?(health|healthz|ready|readyz|livez)\/?$/.test(path)
    )
      return true;
    const ip = client(req);
    let delay = take('all:' + ip, 600, 50);
    if (!delay && req.method !== 'GET' && req.method !== 'HEAD') {
      if (codes.test(path)) delay = take('code:' + ip, 30, 0.5);
      else if (login.test(path)) delay = take('login:' + ip, 120, 2);
    }
    if (!delay) return true;
    res.statusCode = 429;
    res.setHeader('Retry-After', String(delay));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ statusCode: 429, message: 'Too many requests' }));
    return false;
  };
}

export const allowRequest = createGuard();
export function apiGuard(req: IncomingMessage, res: ServerResponse, next: () => void) {
  if (allowRequest(req, res)) next();
}
