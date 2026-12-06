import { createServer, type IncomingMessage } from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const env = process.env;
const service = env.HEROSMS_SERVICE_CODE ?? '';
const country = Number(env.HEROSMS_COUNTRY_ID);
const maxPrice = Number(env.HEROSMS_MAX_PRICE);
const token = env.SMSBRIDGE_TOKEN ?? '';
const adminUsername = env.SMSBRIDGE_ADMIN_USERNAME?.trim() ?? '';
const adminPassword = env.SMSBRIDGE_ADMIN_PASSWORD ?? '';
if ((adminUsername || adminPassword) && (!adminUsername || adminPassword.length < 12)) {
  throw new Error('请设置管理员用户名和至少 12 个字符的管理员密码');
}
const base = new URL(env.HEROSMS_BASE_URL || 'https://hero-sms.com/api/v1');
if (!env.HEROSMS_API_KEY || !/^[a-z0-9_-]+$/i.test(service) ||
    !env.HEROSMS_COUNTRY_ID?.trim() || !Number.isSafeInteger(country) || country < 0 ||
    !Number.isFinite(maxPrice) || maxPrice < 0.0067 || (token && token.length < 24) ||
    base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
  throw new Error('请检查 HeroSMS 配置。若设置 SMSBRIDGE_TOKEN，需至少 24 字符');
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
  CREATE TABLE IF NOT EXISTS email_allowlist (
    email TEXT PRIMARY KEY,
    remaining INTEGER NOT NULL CHECK (remaining >= 0),
    enabled INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS hero_catalog (
    origin TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    refreshed_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS email_claims (
    order_id TEXT PRIMARY KEY REFERENCES orders(external_id),
    email TEXT NOT NULL REFERENCES email_allowlist(email),
    secret_hash TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'reserved'
  );
  CREATE UNIQUE INDEX IF NOT EXISTS one_reserved_claim
    ON email_claims(email) WHERE state = 'reserved';
  CREATE TRIGGER IF NOT EXISTS charge_email_claim
    AFTER UPDATE OF state ON orders WHEN NEW.state = 'received' AND OLD.state = 'waiting'
  BEGIN
    UPDATE email_allowlist SET remaining = remaining - 1
      WHERE email = (SELECT email FROM email_claims WHERE order_id = NEW.external_id AND state = 'reserved');
    UPDATE email_claims SET state = 'used' WHERE order_id = NEW.external_id AND state = 'reserved';
  END;
  CREATE TRIGGER IF NOT EXISTS release_email_claim
    AFTER UPDATE OF state ON orders WHEN NEW.state IN ('purchase_rejected', 'cancelled', 'expired')
  BEGIN
    UPDATE email_claims SET state = 'released' WHERE order_id = NEW.external_id AND state = 'reserved';
  END;
`);
const orderColumns = new Set(db.prepare('PRAGMA table_info(orders)').all().map(column => column.name));
if (!orderColumns.has('created_at')) db.exec('ALTER TABLE orders ADD COLUMN created_at TEXT');
if (!orderColumns.has('country_id')) db.exec('ALTER TABLE orders ADD COLUMN country_id INTEGER');
if (!orderColumns.has('country_phone_code')) db.exec('ALTER TABLE orders ADD COLUMN country_phone_code TEXT');
if (!orderColumns.has('received_at')) db.exec('ALTER TABLE orders ADD COLUMN received_at TEXT');
if (!orderColumns.has('service_name')) db.exec('ALTER TABLE orders ADD COLUMN service_name TEXT');
if (!orderColumns.has('service_code')) db.exec('ALTER TABLE orders ADD COLUMN service_code TEXT');
if (!orderColumns.has('country_name')) db.exec('ALTER TABLE orders ADD COLUMN country_name TEXT');
const select = db.prepare('SELECT * FROM orders WHERE external_id = ?');
const html = readFileSync(new URL('./index.html', import.meta.url));
const redeemPage = readFileSync(new URL('./redeem.html', import.meta.url));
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
let loginFailures = 0;
let loginWindowEnds = 0;

function matches(actual: string, value: string) {
  const expected = Buffer.from(value);
  const received = Buffer.from(actual);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

function sessionSignature(expiry: string) {
  return createHmac('sha256', adminPassword)
    .update(JSON.stringify(['smsbridge-admin', adminUsername, expiry])).digest('hex');
}

function authorized(req: IncomingMessage) {
  if (token && matches(req.headers.authorization ?? '', 'Bearer ' + token)) return true;
  if (!adminUsername || req.headers['x-smsbridge-client'] !== 'web') return false;
  const cookie = req.headers.cookie?.match(/(?:^|;\s*)smsbridge_session=(\d+)\.([a-f0-9]{64})(?:;|$)/);
  return !!cookie && Number(cookie[1]) > Math.floor(Date.now() / 1000) &&
    matches(cookie[2], sessionSignature(cookie[1]));
}

function emailAddress(value: unknown) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, '请输入有效的邮箱地址');
  }
  return email;
}

function eligibility(email: string) {
  const entry = db.prepare('SELECT remaining, enabled FROM email_allowlist WHERE email = ?').get(email);
  const pending = !!db.prepare("SELECT 1 FROM email_claims WHERE email = ? AND state = 'reserved'").get(email);
  const remaining = entry?.enabled ? Number(entry.remaining) : 0;
  return { remaining, pending, eligible: remaining > 0 && !pending };
}

function purchaseLimit(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.0067 || value > maxPrice) {
    throw new HttpError(400, '购号限价超出配置范围');
  }
  return value;
}

function claimHash(secret: unknown) {
  if (typeof secret !== 'string' || !/^[a-f0-9]{64}$/.test(secret)) {
    throw new HttpError(404, '查不到这个订单');
  }
  return createHash('sha256').update(secret).digest('hex');
}

function verifyClaim(id: string, hash: string) {
  const claim = db.prepare('SELECT secret_hash FROM email_claims WHERE order_id = ?').get(id);
  if (!claim || !matches(hash, String(claim.secret_hash))) throw new HttpError(404, '查不到这个订单');
}

function reserveClaim(id: string, email: string, hash: string) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!eligibility(email).eligible) throw new HttpError(409, '没有可用次数，或已有接码订单正在处理');
    db.prepare("INSERT INTO orders (external_id, state) VALUES (?, 'purchase_unknown')").run(id);
    db.prepare('INSERT INTO email_claims (order_id, email, secret_hash) VALUES (?, ?, ?)').run(id, email, hash);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

type Catalog = {
  services: { code: string; name: string }[];
  countries: { id: number; name: string; english?: string }[];
};
let catalogRefresh: Promise<Catalog> | undefined;
const catalogLifetime = 6 * 60 * 60 * 1000;
const catalogOrigin = base.origin;

async function directory(action: string) {
  const url = new URL('/stubs/handler_api.php', base);
  url.search = new URLSearchParams({ action, ...(action === 'getServicesList' ? { lang: 'en' } : {}) }).toString();
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new HttpError(502, 'HeroSMS 目录暂时无法更新');
  return response.json();
}

async function refreshCatalog(): Promise<Catalog> {
  const [serviceList, countryList] = await Promise.all([directory('getServicesList'), directory('getCountries')]);
  const services: Catalog['services'] = (Array.isArray(serviceList?.services) ? serviceList.services : [])
    .filter(item => typeof item?.code === 'string' && /^[a-z0-9_-]+$/i.test(item.code) && typeof item.name === 'string')
    .map(item => ({ code: item.code, name: item.name }));
  const countries: Catalog['countries'] = Object.values(countryList ?? {})
    .flatMap((item: any) => Number.isSafeInteger(item?.id) && item.id >= 0 && (item.chn || item.eng)
      ? [{ id: item.id, name: String(item.chn || item.eng), english: String(item.eng ?? '') }] : []);
  if (!services.length || !countries.length) throw new HttpError(502, 'HeroSMS 目录未返回有效数据');
  const result = { services, countries };
  db.prepare('INSERT OR REPLACE INTO hero_catalog VALUES (?, ?, ?)').run(catalogOrigin, JSON.stringify(result), Date.now());
  return result;
}

let catalogRetryAt = 0;
async function catalog(): Promise<Catalog> {
  const row = db.prepare('SELECT payload, refreshed_at FROM hero_catalog WHERE origin = ?').get(catalogOrigin);
  if (Date.now() >= catalogRetryAt && (!row || Date.now() - Number(row.refreshed_at) >= catalogLifetime)) {
    catalogRefresh ??= refreshCatalog().catch(error => {
      catalogRetryAt = Date.now() + 60_000;
      throw error;
    }).finally(() => { catalogRefresh = undefined; });
  }
  if (row) {
    void catalogRefresh?.catch(() => {});
    return JSON.parse(String(row.payload));
  }
  if (catalogRefresh) return catalogRefresh;
  throw new HttpError(502, '服务目录暂时不可用，请稍后重试');
}

const catalogTimer = setInterval(() => { void catalog().catch(() => {}); }, 60_000);
catalogTimer.unref();

async function selection(code: unknown, id: unknown) {
  const list = await catalog();
  const selectedService = list.services.find(item => item.code === code);
  const selectedCountry = list.countries.find(item => item.id === id);
  if (!selectedService || !selectedCountry) throw new HttpError(400, '请选择有效的服务和国家');
  return { code: selectedService.code, id: selectedCountry.id, serviceName: selectedService.name, countryName: selectedCountry.name };
}

type Quote = { service: string; country: number; maxPrice: number; price: number | null; stock: number; quotedAt: string };
const quotes = new Map<string, { expires: number; value: Quote }>();
const quoteRequests = new Map<string, Promise<Quote>>();

async function fetchQuote(code: string, id: number): Promise<Quote> {
  const query = new URLSearchParams({ services: code, countries: String(id) });
  const response = await hero('/activations/offers/sms?' + query);
  const body = await response.json().catch(() => null);
  const noOffer = response.status === 404 && body?.title === 'OFFER_NOT_FOUND';
  if ((!response.ok && !noOffer) || (response.ok && !body?.data)) {
    throw new HttpError(502, 'HeroSMS 报价查询失败（HTTP ' + response.status + '）');
  }
  const offer = noOffer ? undefined : body.data[code]?.[id];
  const value = { service: code, country: id, maxPrice, price: offer?.prices?.min ?? null,
    stock: offer?.counts?.total ?? 0, quotedAt: new Date().toISOString() };
  const key = code + ':' + id;
  quotes.delete(key);
  quotes.set(key, { expires: Date.now() + 30_000, value });
  if (quotes.size > 500) quotes.delete(quotes.keys().next().value!);
  return value;
}

function quote(code = service, id = country) {
  const key = code + ':' + id;
  const cached = quotes.get(key);
  if (cached && cached.expires > Date.now()) return Promise.resolve(cached.value);
  let pending = quoteRequests.get(key);
  if (!pending) {
    pending = fetchQuote(code, id).finally(() => quoteRequests.delete(key));
    quoteRequests.set(key, pending);
  }
  return pending;
}

async function buy(id: string, limit: number, chosen = { code: service, id: country, serviceName: '', countryName: '' }) {

  const response = await hero('/activations', 'POST', {
    service: chosen.code, country: chosen.id, amount: 1, maxPrice: limit, verificationType: 'sms',
  });
  if ([400, 401, 403, 404, 422, 429].includes(response.status)) {
    quotes.delete(chosen.code + ':' + chosen.id);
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
    price = ?, expires_at = ?, created_at = ?, country_id = ?, country_phone_code = ?,
    service_name = ?, country_name = ?, service_code = ? WHERE external_id = ?`).run(
    String(activation.id), String(activation.phone),
    typeof activation.price === 'number' ? activation.price : null,
    typeof activation.expiredAt === 'string' ? activation.expiredAt : null,
    typeof activation.createdAt === 'string' ? activation.createdAt : new Date().toISOString(),
    Number.isSafeInteger(activation.country) ? activation.country : chosen.id,
    /^[1-9][0-9]{0,2}$/.test(String(activation.countryPhoneCode)) ? String(activation.countryPhoneCode) : null,
    chosen.serviceName || null, chosen.countryName || null, chosen.code, id,
  );
  const initialCode = activation.otpLast?.smsCode;
  if (typeof initialCode === 'string' && initialCode.trim()) {
    recordCode(id, initialCode, activation.otpLast?.receivedAt);
  }
  return select.get(id);
}

function recordCode(id: string, code: string, receivedAt: unknown) {
  const at = typeof receivedAt === 'string' && Number.isFinite(Date.parse(receivedAt))
    ? receivedAt : new Date().toISOString();
  db.prepare("UPDATE orders SET state = 'received', code = ?, received_at = ? WHERE external_id = ? AND state = 'waiting'")
    .run(code, at, id);
}

async function legacyActivationStatus(id: string) {
  const url = new URL('/stubs/handler_api.php', base);
  url.search = new URLSearchParams({ action: 'getStatus', id, api_key: env.HEROSMS_API_KEY! }).toString();
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new HttpError(502, 'HeroSMS 暂未确认订单状态');
  const body = (await response.text()).trim();
  const status = body.startsWith('"') ? JSON.parse(body) : body;
  if (typeof status !== 'string') throw new HttpError(502, 'HeroSMS 暂未确认订单状态');
  return status;
}

function reconcileActivation(id: string, status: string, expired: boolean) {
  const match = /^STATUS_(?:OK|WAIT_RETRY):([^\s:]+)$/.exec(status);
  if (match) {
    recordCode(id, match[1], null);
    return select.get(id);
  }
  if (status === 'STATUS_CANCEL') {
    db.prepare('UPDATE orders SET state = ? WHERE external_id = ?')
      .run(expired ? 'expired' : 'cancelled', id);
    return select.get(id);
  }
}

async function cancellationFailure(response: Response) {
  const body = await response.text().catch(() => '');
  let title = body.trim();
  let minimum = 120;
  try {
    const error = JSON.parse(body);
    title = typeof error === 'string' ? error : error?.title;
    if (Number.isSafeInteger(error?.info?.minActivationTime) && error.info.minActivationTime > 0) {
      minimum = error.info.minActivationTime;
    }
  } catch { /* Compatibility responses may be plain text. */ }
  if (title === 'EARLY_CANCEL_DENIED') {
    return new HttpError(409, 'HeroSMS 要求购号满 ' + minimum + ' 秒后才能取消，请稍后重试。');
  }
  if (title === 'FREE_CANCELLATION_EXPIRED') {
    return new HttpError(409, 'HeroSMS 的免费取消时限已过，订单仍会继续同步。');
  }
  return new HttpError(502, 'HeroSMS 未确认取消（HTTP ' + response.status +
    (/^[A-Z][A-Z0-9_]{1,63}$/.test(title) ? '，' + title : '') + '），订单仍会继续同步。');
}

async function orderAction(id: string, action: string) {
  const order = select.get(id);
  if (!order) throw new HttpError(404, '查不到这个订单');
  if (!['waiting', 'received'].includes(String(order.state))) return order;
  if (busy.has(id)) {
    if (action !== 'status') throw new HttpError(409, '正在查询短信，请稍后重试');
    return order;
  }
  const activation = '/activations/' + encodeURIComponent(String(order.activation_id));
  if (action === 'status' && (order.state === 'received' || Date.now() - Number(order.checked_at) < 5000)) {
    return order;
  }
  busy.add(id);
  try {
    const expiresAt = Date.parse(String(order.expires_at));
    const expired = Number.isFinite(expiresAt) && expiresAt <= Date.now();
    const emailOrder = id.startsWith('claim-');
    if (action === 'status' || (action === 'cancel' && emailOrder && order.state === 'waiting')) {
      db.prepare('UPDATE orders SET checked_at = ? WHERE external_id = ?').run(Date.now(), id);
      const response = await hero(activation + (emailOrder || expired ? '/otp?size=10' : '/otp/last'));
      if (response.ok) {
        const data = (await response.json()).data;
        if ((emailOrder || expired) && !Array.isArray(data)) throw new HttpError(502, '暂时无法查询验证码');
        const otp = Array.isArray(data)
          ? data.find(otp => typeof otp?.smsCode === 'string' && otp.smsCode.trim())
          : data;
        const code = otp?.smsCode;
        if (typeof code === 'string' && code.trim()) {
          recordCode(id, code, otp.receivedAt);
          return select.get(id);
        } else if (expired && Array.isArray(data) && data.length === 0) {
          db.prepare("UPDATE orders SET state = 'expired' WHERE external_id = ?").run(id);
          return select.get(id);
        }
      } else if (emailOrder) {
        const status = await legacyActivationStatus(String(order.activation_id));
        const reconciled = reconcileActivation(id, status, expired);
        if (reconciled) return reconciled;
        if (status !== 'STATUS_WAIT_CODE' && status !== 'STATUS_WAIT_RESEND') {
          throw new HttpError(502, 'HeroSMS 暂未确认订单状态，接码次数仍在占用中');
        }
      } else if (response.status !== 404) {
        throw new HttpError(502, '暂时无法查询验证码');
      }
    }
    if (action !== 'status') {
      const response = action === 'finish'
        ? await hero(activation + '/finish', 'POST')
        : await hero(activation, 'DELETE');
      if (!response.ok && action === 'cancel') {
        const failure = await cancellationFailure(response);
        if (failure.status !== 409) {
          const status = await legacyActivationStatus(String(order.activation_id)).catch(() => '');
          const reconciled = reconcileActivation(id, status, expired);
          if (reconciled) return reconciled;
        }
        throw failure;
      }
      if (!response.ok) throw new HttpError(502, 'HeroSMS 未确认订单操作（HTTP ' + response.status + '）');
      db.prepare('UPDATE orders SET state = ?, code = NULL WHERE external_id = ?')
        .run(action === 'finish' ? 'finished' : 'cancelled', id);
    }
    return select.get(id);
  } finally {
    busy.delete(id);
  }
}

// Poll reserved orders even if their owner closes the browser.
let checkingClaims = false;
setInterval(async () => {
  if (checkingClaims) return;
  checkingClaims = true;
  try {
    const pending = db.prepare(`SELECT orders.external_id FROM orders JOIN email_claims
      ON email_claims.order_id = orders.external_id
      WHERE orders.state = 'waiting' AND orders.checked_at <= ?
      ORDER BY orders.checked_at LIMIT 10`).all(Date.now() - 5000);
    await Promise.allSettled(pending.map(order => orderAction(String(order.external_id), 'status')));
  } finally {
    checkingClaims = false;
  }
}, 5000).unref();

createServer(async (req, res) => {
  const path = req.url ?? '/';
  if (req.method === 'GET' && (path === '/' || path === '/admin')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      .end(path === '/admin' ? html : redeemPage);
    return;
  }
  const send = (status: number, data: unknown) => res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }).end(JSON.stringify(data));
  if (path === '/api/session' && req.method === 'POST') {
    if (req.headers['x-smsbridge-client'] !== 'web') return send(401, { error: '请先登录' });
    if (!adminUsername) return send(503, { error: '服务器尚未配置管理员账号和密码' });
    let credentials;
    try {
      credentials = await readJson(req);
    } catch (error) {
      if (error instanceof HttpError) return send(error.status, { error: error.message });
      return send(400, { error: '登录请求无效' });
    }
    if (Date.now() >= loginWindowEnds) {
      loginFailures = 0;
      loginWindowEnds = Date.now() + 60_000;
    }
    if (loginFailures >= 10) return send(429, { error: '登录尝试过多，请稍后重试' });
    if (typeof credentials?.username !== 'string' || typeof credentials?.password !== 'string' ||
        !matches(credentials.username.trim(), adminUsername) || !matches(credentials.password, adminPassword)) {
      loginFailures++;
      return send(401, { error: '管理员账号或密码错误' });
    }
    loginFailures = 0;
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
  try {
    if (req.method === 'POST' && path === '/api/redeem/eligibility') {
      const access = eligibility(emailAddress((await readJson(req))?.email));
      return send(200, access);
    }
    if (req.method === 'GET' && path === '/api/redeem/catalog') {
      return send(200, { ...(await catalog()), defaults: { service, country } });
    }
    if (req.method === 'POST' && path === '/api/redeem/quote') {
      const body = await readJson(req);
      if (!eligibility(emailAddress(body?.email)).eligible) throw new HttpError(409, '没有可用接码次数');
      const chosen = await selection(body?.service, body?.country);
      return send(200, await quote(chosen.code, chosen.id));
    }
    if (req.method === 'POST' && path === '/api/redeem/orders') {
      const body = await readJson(req);
      const id = body?.externalId;
      if (typeof id !== 'string' || !/^claim-[a-f0-9-]{36}$/.test(id)) throw new HttpError(400, '订单号格式无效');
      const hash = claimHash(req.headers['x-smsbridge-order-key']);
      if (select.get(id)) {
        verifyClaim(id, hash);
        return send(200, select.get(id));
      }
      const limit = purchaseLimit(body?.maxPrice);
      const email = emailAddress(body?.email);
      if (!eligibility(email).eligible) throw new HttpError(409, '没有可用次数，或已有接码订单正在处理');
      const chosen = await selection(body?.service, body?.country);
      const offer = await quote(chosen.code, chosen.id);
      if (select.get(id)) {
        verifyClaim(id, hash);
        return send(200, select.get(id));
      }
      if (!offer.stock || offer.price == null || offer.price > limit) {
        throw new HttpError(409, '当前报价或库存已变化，请重新查询报价');
      }
      reserveClaim(id, email, hash);
      return send(200, await buy(id, limit, chosen));
    }
    const claim = /^\/api\/redeem\/orders\/(claim-[a-f0-9-]{36})(?:\/(finish|cancel))?$/.exec(path);
    if (claim && req.method === (claim[2] ? 'POST' : 'GET')) {
      verifyClaim(claim[1], claimHash(req.headers['x-smsbridge-order-key']));
      const order = select.get(claim[1]);
      if ((claim[2] === 'finish' && order?.state !== 'received') ||
          (claim[2] === 'cancel' && order?.state !== 'waiting')) return send(200, order);
      return send(200, await orderAction(claim[1], claim[2] ?? 'status'));
    }
    if (!authorized(req)) return send(401, { error: '请先登录或检查 API 访问权限' });
    if (path === '/api/session' && req.method === 'GET') return send(200, { authenticated: true });
    if (path === '/api/admin/emails') {
      if (req.method === 'GET') return send(200, db.prepare(`SELECT e.email, e.remaining, e.enabled,
        EXISTS(SELECT 1 FROM email_claims WHERE email = e.email AND state = 'reserved') AS pending,
        COALESCE(success.count, 0) AS success_count, success.last_received_at
        FROM email_allowlist e
        LEFT JOIN (
          SELECT c.email, COUNT(*) AS count,
            strftime('%Y-%m-%dT%H:%M:%fZ', MAX(julianday(o.received_at))) AS last_received_at
          FROM email_claims c JOIN orders o ON o.external_id = c.order_id
          WHERE c.state = 'used' GROUP BY c.email
        ) success ON success.email = e.email
        ORDER BY e.email`).all());
      if (req.method === 'POST') {
        const email = emailAddress((await readJson(req))?.email);
        db.prepare('INSERT OR IGNORE INTO email_allowlist (email, remaining) VALUES (?, 1)').run(email);
        return send(200, { email });
      }
      if (req.method === 'PATCH') {
        const body = await readJson(req);
        const email = emailAddress(body?.email);
        const extra = body?.extra ?? 0;
        if (!Number.isSafeInteger(extra) || extra < 0 || extra > 1000 ||
            (body.enabled !== undefined && typeof body.enabled !== 'boolean')) {
          throw new HttpError(400, '额度或启用状态无效');
        }
        const result = db.prepare('UPDATE email_allowlist SET remaining = remaining + ?, enabled = COALESCE(?, enabled) WHERE email = ?')
          .run(extra, body.enabled === undefined ? null : Number(body.enabled), email);
        if (!result.changes) throw new HttpError(404, '邮箱不存在');
        return send(200, { email });
      }
    }
    if (req.method === 'GET' && path === '/api/quote') {
      return send(200, await quote());
    }
    if (req.method === 'POST' && path === '/api/orders') {
      const body = await readJson(req);
      const id = body?.externalId;
      if (typeof id !== 'string' || !/^[a-z0-9_-]{1,100}$/i.test(id)) throw new HttpError(400, '外部订单号格式无效');
      const existing = select.get(id);
      if (existing) return send(200, existing);
      if (id.startsWith('claim-')) throw new HttpError(400, '订单号前缀保留');
      const limit = purchaseLimit(body?.maxPrice);
      const inserted = db.prepare("INSERT OR IGNORE INTO orders (external_id, state) VALUES (?, 'purchase_unknown')").run(id);
      if (!inserted.changes) return send(200, select.get(id));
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
