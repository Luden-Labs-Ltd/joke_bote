const test = require('node:test');
const assert = require('node:assert/strict');
let createGuard, localDocsEnabled;
test.before(async () => {
  ({ createGuard, localDocsEnabled } = await import('../dist/api-guard.js'));
});

test('hosted docs stay off even with legacy overrides', () => {
  process.env.ENABLE_SWAGGER =
    process.env.SWAGGER_ENABLED =
    process.env.ENABLE_LOCAL_API_DOCS =
      'true';
  delete process.env.RAILWAY_ENVIRONMENT_ID;
  delete process.env.RAILWAY_SERVICE_ID;
  process.env.NODE_ENV = 'production';
  assert.equal(localDocsEnabled(), false);
  process.env.NODE_ENV = 'development';
  assert.equal(localDocsEnabled(), true);
  process.env.RAILWAY_SERVICE_ID = 'fixture';
  assert.equal(localDocsEnabled(), false);
});

test('separate budgets, headers, client isolation and refill', () => {
  process.env.RAILWAY_SERVICE_ID = 'fixture';
  let time = 0;
  const allow = createGuard(() => time);
  const send = (url, ip = '192.0.2.1', method = 'POST', forwarded = '') => {
    const headers = {
      'x-railway-edge': 'fixture',
      'x-real-ip': ip,
      'x-forwarded-for': forwarded,
    };
    const res = {
      setHeader(k, v) {
        this[k] = v;
      },
      end(body) {
        assert.equal(JSON.parse(body).statusCode, 429);
      },
    };
    if (allow({ url, method, headers, socket: { remoteAddress: '::1' } }, res)) return 0;
    assert.equal(res.statusCode, 429);
    return Number(res['Retry-After']);
  };
  for (let i = 0; i < 30; i++) assert.equal(send('/auth/otp/request'), 0);
  assert.equal(send('/auth/OTP/request/?x=1', undefined, 'POST', '203.0.113.1'), 2);
  assert.equal(send('/auth/otp/request', '192.0.2.2'), 0);
  for (let i = 0; i < 120; i++) assert.equal(send('/api/auth/login'), 0);
  assert.equal(send('/api/auth/login'), 1);
  assert.equal(send('/webhooks/payments'), 0);
  time = 2000;
  assert.equal(send('/auth/otp/request'), 0);
  for (let i = 0; i < 600; i++) assert.equal(send('/api/items', '192.0.2.3', 'GET'), 0);
  assert.equal(send('/api/items', '192.0.2.3', 'GET'), 1);
  assert.equal(send('/api/items', '192.0.2.3', 'OPTIONS'), 0);
  assert.equal(send('/health', '192.0.2.3', 'GET'), 0);
  time += 1000;
  assert.equal(send('/api/items', '192.0.2.3', 'GET'), 0);
});
