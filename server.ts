import { createServer, type IncomingMessage } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const env = process.env;
const service = env.HEROSMS_SERVICE_CODE ?? '';
const country = Number(env.HEROSMS_COUNTRY_ID);
const maxPrice = Number(env.HEROSMS_MAX_PRICE);
const token = env.SMSBRIDGE_TOKEN ?? '';
const base = new URL(env.HEROSMS_BASE_URL || 'https://hero-sms.com/api/v1');
if (!env.HEROSMS_API_KEY || !/^[a-z0-9_-]+$/i.test(service) ||
    !env.HEROSMS_COUNTRY_ID?.trim() || !Number.isSafeInteger(country) || country < 0 ||
    !Number.isFinite(maxPrice) || maxPrice < 0.0067 || token.length < 24 ||
    base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
  throw new Error('请检查 .env 中的 HeroSMS 配置和 SMSBRIDGE_TOKEN（至少 24 字符）');
}

mkdirSync('data', { recursive: true });
const db = new DatabaseSync('data/orders.sqlite');
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS orders (
    external_id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    activation_id TEXT,
    phone TEXT,
    price REAL,
    expires_at TEXT,
    code TEXT,
    checked_at INTEGER NOT NULL DEFAULT 0
  );
`);
const select = db.prepare('SELECT * FROM orders WHERE external_id = ?');
const html = readFileSync(new URL('./index.html', import.meta.url));
const busy = new Set<string>();

class HttpError extends Error {
  constructor(publicStatus: number, message: string) {
    super(message);
    this.status = publicStatus;
  }
  status: number;
}

async function hero(path: string, method = 'GET', payload?: object) {
  return fetch(base.href.replace(/\/$/, '') + path, {
    method,
    headers: {
      Authorization: 'ApiKey ' + env.HEROSMS_API_KEY,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: payload ? JSON.stringify(payload) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
  });
}

async function readJson(req: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4096) throw new HttpError(413, '请求过大');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new HttpError(400, '请求需要有效的 JSON');
  }
}

const sessionAge = 30 * 24 * 60 * 60;

function matches(actual: string, value: string) {
  const expected = Buffer.from(value);
  const received = Buffer.from(actual);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

function sessionSignature(expiry: string) {
  return createHmac('sha256', token).update('smsbridge-session:' + expiry).digest('hex');
}

function authorized(req: IncomingMessage) {
  if (matches(req.headers.authorization ?? '', 'Bearer ' + token)) return true;
  if (req.headers['x-smsbridge-client'] !== 'web') return false;
  const cookie = req.headers.cookie?.match(/(?:^|;\s*)smsbridge_session=(\d+)\.([a-f0-9]{64})(?:;|$)/);
  return !!cookie && Number(cookie[1]) > Math.floor(Date.now() / 1000) &&
    matches(cookie[2], sessionSignature(cookie[1]));
}

async function buy(id: string, limit: number) {
  const inserted = db.prepare(
    "INSERT OR IGNORE INTO orders (external_id, state) VALUES (?, 'purchase_unknown')"
  ).run(id);
  if (!inserted.changes) return select.get(id);

  const response = await hero('/activations', 'POST', {
    service, country, amount: 1, maxPrice: limit, verificationType: 'sms',
  });
  if ([400, 401, 403, 404, 422, 429].includes(response.status)) {
    db.prepare("UPDATE orders SET state = 'purchase_rejected' WHERE external_id = ?").run(id);
    return select.get(id);
  }
  if (!response.ok) throw new HttpError(502, '购号结果待核对，请使用原订单号查询');
  const activation = (await response.json()).data?.[0];
  if (activation?.id == null ||
      !(typeof activation.phone === 'string' || Number.isSafeInteger(activation.phone))) {
    throw new HttpError(502, '购号结果待核对，请使用原订单号查询');
  }
  db.prepare(`UPDATE orders SET state = 'waiting', activation_id = ?, phone = ?,
    price = ?, expires_at = ? WHERE external_id = ?`).run(
    String(activation.id), String(activation.phone),
    typeof activation.price === 'number' ? activation.price : null,
    typeof activation.expiredAt === 'string' ? activation.expiredAt : null, id,
  );
  return select.get(id);
}

async function orderAction(id: string, action: string) {
  const order = select.get(id);
  if (!order) throw new HttpError(404, '查不到这个订单');
  if (!['waiting', 'received'].includes(String(order.state)) || busy.has(id)) return order;
  const activation = '/activations/' + encodeURIComponent(String(order.activation_id));
  if (action === 'status' && (order.state === 'received' || Date.now() - Number(order.checked_at) < 5000)) {
    return order;
  }
  busy.add(id);
  try {
    if (action === 'status') {
      db.prepare('UPDATE orders SET checked_at = ? WHERE external_id = ?').run(Date.now(), id);
      const response = await hero(activation + '/otp/last');
      if (response.ok) {
        const code = (await response.json()).data?.smsCode;
        if (typeof code === 'string' && code) {
          db.prepare("UPDATE orders SET state = 'received', code = ? WHERE external_id = ?").run(code, id);
        }
      } else if (response.status !== 404) {
        throw new HttpError(502, '暂时无法查询验证码');
      }
    } else {
      const response = action === 'finish'
        ? await hero(activation + '/finish', 'POST')
        : await hero(activation, 'DELETE');
      if (!response.ok) throw new HttpError(502, 'HeroSMS 未确认订单操作（HTTP ' + response.status + '）');
      db.prepare('UPDATE orders SET state = ?, code = NULL WHERE external_id = ?')
        .run(action === 'finish' ? 'finished' : 'cancelled', id);
    }
    return select.get(id);
  } finally {
    busy.delete(id);
  }
}

createServer(async (req, res) => {
  const path = req.url ?? '/';
  if (req.method === 'GET' && path === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    return;
  }
  const send = (status: number, data: unknown) => res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }).end(JSON.stringify(data));
  if (path === '/api/session' && req.method === 'POST') {
    if (req.headers['x-smsbridge-client'] !== 'web' ||
        !matches(req.headers.authorization ?? '', 'Bearer ' + token)) {
      return send(401, { error: '访问令牌无效' });
    }
    const expiry = String(Math.floor(Date.now() / 1000) + sessionAge);
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', 'smsbridge_session=' + expiry + '.' + sessionSignature(expiry) +
      '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + sessionAge + secure);
    return send(200, { authenticated: true });
  }
  if (path === '/api/session' && req.method === 'DELETE' && req.headers['x-smsbridge-client'] === 'web') {
    res.setHeader('Set-Cookie', 'smsbridge_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
    return send(200, { authenticated: false });
  }
  if (!authorized(req)) return send(401, { error: '访问令牌无效' });
  if (path === '/api/session' && req.method === 'GET') return send(200, { authenticated: true });
  try {
    if (req.method === 'GET' && path === '/api/quote') {
      const query = new URLSearchParams({ services: service, countries: String(country) });
      const response = await hero('/activations/offers/sms?' + query);
      if (!response.ok) throw new HttpError(502, 'HeroSMS 报价查询失败（HTTP ' + response.status + '）');
      const offer = (await response.json()).data?.[service]?.[country];
      return send(200, { service, country, maxPrice, price: offer?.prices?.min ?? null, stock: offer?.counts?.total ?? 0 });
    }
    if (req.method === 'POST' && path === '/api/orders') {
      const body = await readJson(req);
      const id = body?.externalId;
      if (typeof id !== 'string' || !/^[a-z0-9_-]{1,100}$/i.test(id)) throw new HttpError(400, '外部订单号格式无效');
      const existing = select.get(id);
      if (existing) return send(200, existing);
      const limit = body?.maxPrice;
      if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0.0067 || limit > maxPrice) {
        throw new HttpError(400, '购号限价超出配置范围');
      }
      return send(200, await buy(id, limit));
    }
    const match = /^\/api\/orders\/([a-z0-9_-]{1,100})(?:\/(finish|cancel))?$/i.exec(path);
    if (match && req.method === (match[2] ? 'POST' : 'GET')) {
      return send(200, await orderAction(match[1], match[2] ?? 'status'));
    }
    return send(404, { error: '接口不存在' });
  } catch (error) {
    return error instanceof HttpError
      ? send(error.status, { error: error.message })
      : send(502, { error: '请求未完成。如已提交购号，请使用原订单号查询' });
  }
}).listen(8080, '0.0.0.0', () => console.log('SmsBridge listening on port 8080'));
