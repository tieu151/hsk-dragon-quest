// Kiểm thử tự động toàn diện Giai đoạn 1:
// - Supabase Auth + @supabase/ssr Cookie httpOnly, Secure, SameSite=Lax
// - Zod validation (client & server), mật khẩu >= 10 ký tự, kiểm tra lộ mật khẩu HIBP k-Anonymity
// - Thông báo chung chung chống dò email (Anti-Enumeration)
// - CAPTCHA Turnstile + Rate Limit + CSRF Origin check + Chặn tài khoản bị khóa (is_banned)
// - Đăng nhập bằng cả Email và Username (VD: chotieu) + Đăng xuất mọi thiết bị

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import authHandler from '../api/auth.js';
import configHandler from '../api/config.js';
import { _resetMemoryRateLimits } from '../lib/security.js';
import { provisionSeedUser } from '../scripts/provision-user.mjs';

const SUPABASE_TEST_ORIGIN = 'https://test-proj.supabase.co';
process.env.SUPABASE_URL = SUPABASE_TEST_ORIGIN;
process.env.SUPABASE_ANON_KEY = 'anon_public_test_key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service_role_secret_test_key';
process.env.SITE_URL = 'https://hsk-dragon-quest.vercel.app';
delete process.env.TURNSTILE_SECRET_KEY;
delete process.env.SKIP_HIBP_CHECK;

// Tạo mật khẩu ngẫu nhiên lúc chạy test (không bao giờ lưu mật khẩu thật trong code)
const STRONG_PASS_1 = `Dragon#${crypto.randomBytes(4).toString('hex')}9`;
const STRONG_PASS_2 = `Quest@${crypto.randomBytes(4).toString('hex')}7`;
const LEAKED_PASS = 'Password12345';
const LEAKED_SHA1 = crypto.createHash('sha1').update(LEAKED_PASS, 'utf8').digest('hex').toUpperCase();

// ---------- Giả lập GoTrue + PostgREST + HIBP + Turnstile trong bộ nhớ ----------
const dbUsers = new Map(); // id -> user
const dbProfiles = new Map(); // id -> profile
const activeSessions = new Map(); // accessToken -> userId
let idSeq = 0;

function makeJwt(payload) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig`;
}

function toGoTrueUser(u) {
  return {
    id: u.id,
    aud: 'authenticated',
    role: 'authenticated',
    email: u.email,
    email_confirmed_at: u.confirmed ? '2026-12-01T00:00:00Z' : null,
    user_metadata: u.user_metadata || {},
    app_metadata: { provider: 'email', ...(u.app_metadata || {}) },
    created_at: '2026-12-01T00:00:00Z'
  };
}

function issueSession(u) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const access_token = makeJwt({ sub: u.id, email: u.email, role: 'authenticated', aal: 'aal1', exp });
  const refresh_token = `ref_${crypto.randomBytes(8).toString('hex')}`;
  activeSessions.set(access_token, u.id);
  return {
    access_token,
    refresh_token,
    expires_in: 3600,
    expires_at: exp,
    token_type: 'bearer',
    user: toGoTrueUser(u)
  };
}

function jsonRes(status, data) {
  const raw = JSON.stringify(data);
  return new Response(raw, {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

let hibpQueries = [];

globalThis.fetch = async (input, init = {}) => {
  const rawUrl = typeof input === 'string' ? input : input.url;
  const u = new URL(rawUrl);
  const method = (init.method || (typeof input === 'object' && input.method) || 'GET').toUpperCase();
  const rawBody = init.body ? String(init.body) : '';
  const headersObj = new Headers(init.headers || {});
  const authHeader = headersObj.get('authorization') || '';
  const bearer = authHeader.replace(/^Bearer\s+/i, '').trim();

  // 1. Giả lập HaveIBeenPwned k-Anonymity API
  if (u.origin === 'https://api.pwnedpasswords.com') {
    const prefix = u.pathname.split('/').pop();
    hibpQueries.push(prefix);
    assert.equal(prefix.length, 5, 'Chỉ được gửi đúng 5 ký tự đầu của SHA-1 tới HIBP!');
    if (prefix === LEAKED_SHA1.slice(0, 5)) {
      return new Response(`${LEAKED_SHA1.slice(5)}:48291\r\n00000000000000000000000000000000000:0`, {
        status: 200
      });
    }
    return new Response('FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF:1\r\n', { status: 200 });
  }

  // 2. Giả lập Cloudflare Turnstile siteverify
  if (u.origin === 'https://challenges.cloudflare.com') {
    const params = new URLSearchParams(rawBody);
    const tok = params.get('response');
    return jsonRes(200, { success: tok === 'valid_turnstile_token' });
  }

  assert.equal(u.origin, SUPABASE_TEST_ORIGIN, `Unexpected external call: ${rawUrl}`);
  const body = rawBody ? JSON.parse(rawBody) : {};

  // GoTrue: Signup
  if (u.pathname === '/auth/v1/signup' && method === 'POST') {
    const email = String(body.email || '').toLowerCase();
    const existing = [...dbUsers.values()].find((x) => x.email === email);
    if (existing) {
      return jsonRes(422, { error_code: 'user_already_exists', msg: 'User already registered' });
    }
    const id = `00000000-0000-4000-8000-${String(++idSeq).padStart(12, '0')}`;
    const usr = {
      id,
      email,
      password: body.password,
      confirmed: false, // Bắt buộc xác minh email!
      user_metadata: body.data || {},
      app_metadata: {}
    };
    dbUsers.set(id, usr);
    dbProfiles.set(id, {
      id,
      email,
      username: body.data?.username || null,
      display_name: body.data?.display_name || email.split('@')[0],
      avatar_url: body.data?.avatar_url || '🐼',
      is_banned: false,
      deleted_at: null,
      migrated_from_local: false,
      last_seen_at: new Date().toISOString()
    });
    return jsonRes(200, toGoTrueUser(usr));
  }

  // GoTrue: Sign in with password
  if (u.pathname === '/auth/v1/token' && method === 'POST') {
    const grant = u.searchParams.get('grant_type');
    if (grant === 'password') {
      const email = String(body.email || '').toLowerCase();
      const usr = [...dbUsers.values()].find((x) => x.email === email);
      if (!usr || usr.password !== body.password) {
        return jsonRes(400, { error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
      }
      if (!usr.confirmed) {
        return jsonRes(400, { error_code: 'email_not_confirmed', msg: 'Email not confirmed' });
      }
      return jsonRes(200, issueSession(usr));
    }
  }

  // GoTrue: Current user / Update user
  if (u.pathname === '/auth/v1/user') {
    const uid = activeSessions.get(bearer);
    const usr = uid ? dbUsers.get(uid) : null;
    if (!usr) return jsonRes(401, { msg: 'Invalid token' });
    if (method === 'GET') return jsonRes(200, toGoTrueUser(usr));
    if (method === 'PUT') {
      if (body.password) usr.password = body.password;
      return jsonRes(200, { user: toGoTrueUser(usr) });
    }
  }

  // GoTrue: Recover
  if (u.pathname === '/auth/v1/recover' && method === 'POST') {
    return jsonRes(200, {});
  }

  // GoTrue: Logout
  if (u.pathname === '/auth/v1/logout' && method === 'POST') {
    const scope = u.searchParams.get('scope');
    const uid = activeSessions.get(bearer);
    if (scope === 'global' && uid) {
      for (const [tok, owner] of activeSessions.entries()) {
        if (owner === uid) activeSessions.delete(tok);
      }
    } else {
      activeSessions.delete(bearer);
    }
    return new Response(null, { status: 204 });
  }

  // GoTrue Admin API (cho provisionSeedUser)
  if (u.pathname.startsWith('/auth/v1/admin/users')) {
    const segId = u.pathname.split('/')[5] || '';
    if (!segId && method === 'POST') {
      const id = `00000000-0000-4000-8000-${String(++idSeq).padStart(12, '0')}`;
      const usr = {
        id,
        email: body.email.toLowerCase(),
        password: body.password,
        confirmed: Boolean(body.email_confirm),
        user_metadata: body.user_metadata || {},
        app_metadata: {}
      };
      dbUsers.set(id, usr);
      return jsonRes(200, { user: toGoTrueUser(usr) });
    }
    if (segId && method === 'PUT') {
      const usr = dbUsers.get(segId);
      if (!usr) return jsonRes(404, { msg: 'Not found' });
      if (body.email) usr.email = body.email.toLowerCase();
      if (body.password) usr.password = body.password;
      if (body.email_confirm !== undefined) usr.confirmed = Boolean(body.email_confirm);
      if (body.user_metadata) usr.user_metadata = { ...usr.user_metadata, ...body.user_metadata };
      return jsonRes(200, { user: toGoTrueUser(usr) });
    }
  }

  // PostgREST RPC
  if (u.pathname.startsWith('/rest/v1/rpc/')) {
    const fnName = u.pathname.split('/').pop();
    if (fnName === 'rpc_resolve_login_email') {
      const ident = String(body.p_identifier || '').toLowerCase();
      const hit = [...dbProfiles.values()].find(
        (p) => p.username && p.username.toLowerCase() === ident && !p.deleted_at
      );
      return jsonRes(200, hit ? hit.email : null);
    }
    if (fnName === 'rpc_check_rate_limit') {
      // Để fallback sang bộ nhớ RAM kiểm thử dễ dàng reset
      return jsonRes(500, { message: 'use memory fallback in unit test' });
    }
  }

  // PostgREST: profiles
  if (u.pathname === '/rest/v1/profiles') {
    if (method === 'GET') {
      const eqId = (u.searchParams.get('id') || '').replace(/^eq\./, '');
      const orExpr = u.searchParams.get('or') || '';
      let rows = [...dbProfiles.values()];
      if (eqId) rows = rows.filter((p) => p.id === eqId);
      else if (orExpr) {
        rows = rows.filter((p) => orExpr.includes(p.username || '__none__') || orExpr.includes(p.email));
      }
      const accept = headersObj.get('accept') || '';
      if (accept.includes('vnd.pgrst.object')) {
        return rows[0] ? jsonRes(200, rows[0]) : jsonRes(406, { code: 'PGRST116', details: '0 rows' });
      }
      return jsonRes(200, rows);
    }
    if (method === 'POST') {
      const rec = Array.isArray(body) ? body[0] : body;
      dbProfiles.set(rec.id, { ...(dbProfiles.get(rec.id) || {}), ...rec });
      return jsonRes(201, [dbProfiles.get(rec.id)]);
    }
    if (method === 'PATCH') {
      const eqId = (u.searchParams.get('id') || '').replace(/^eq\./, '');
      if (eqId && dbProfiles.has(eqId)) {
        dbProfiles.set(eqId, { ...dbProfiles.get(eqId), ...body });
      }
      return jsonRes(200, []);
    }
  }

  throw new Error(`Unhandled fetch in test: ${method} ${rawUrl}`);
};

// Helper mô phỏng gọi Vercel Serverless Function + quản lý Cookie trình duyệt
function createCookieJar() {
  const jar = new Map();
  const rawSetCookieHeaders = [];
  return {
    rawSetCookieHeaders,
    header() {
      return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    },
    absorb(setCookieHeader) {
      const list = Array.isArray(setCookieHeader)
        ? setCookieHeader
        : setCookieHeader
        ? [String(setCookieHeader)]
        : [];
      for (const item of list) {
        rawSetCookieHeaders.push(item);
        const firstPart = item.split(';')[0];
        const eq = firstPart.indexOf('=');
        if (eq > 0) {
          const name = firstPart.slice(0, eq).trim();
          const val = firstPart.slice(eq + 1).trim();
          if (!val || /Max-Age=0/i.test(item)) jar.delete(name);
          else jar.set(name, val);
        }
      }
    },
    size() {
      return jar.size;
    }
  };
}

async function callAuth({
  method = 'POST',
  url = '/api/auth',
  body = undefined,
  ip = '203.0.113.10',
  origin = 'https://hsk-dragon-quest.vercel.app',
  jar = null
} = {}) {
  let statusCode = 200;
  let jsonPayload = null;
  const headersMap = new Map();

  const req = {
    method,
    url,
    body,
    headers: {
      host: 'hsk-dragon-quest.vercel.app',
      'x-forwarded-proto': 'https',
      'x-forwarded-for': ip,
      ...(origin ? { origin } : {}),
      ...(jar && jar.size() > 0 ? { cookie: jar.header() } : {})
    }
  };
  const res = {
    setHeader(k, v) {
      headersMap.set(k.toLowerCase(), v);
    },
    getHeader(k) {
      return headersMap.get(k.toLowerCase());
    },
    status(c) {
      statusCode = c;
      return res;
    },
    json(obj) {
      jsonPayload = obj;
      return res;
    },
    end() {
      return res;
    }
  };

  await authHandler(req, res);
  if (jar) jar.absorb(headersMap.get('set-cookie'));
  return {
    status: statusCode || res.statusCode || 200,
    headers: headersMap,
    body: jsonPayload
  };
}

// =============================================================================
// 1. KIỂM TRA /api/config KHÔNG LỘ BẤT KỲ KHÓA BÍ MẬT NÀO
// =============================================================================
{
  let cfgOut = null;
  configHandler(
    { method: 'GET' },
    {
      setHeader: () => {},
      status: () => ({ json: (o) => { cfgOut = o; } })
    }
  );
  assert.equal(cfgOut.authReady, true);
  assert.equal('supabaseServiceRoleKey' in cfgOut, false);
  assert.equal('supabaseAnonKey' in cfgOut, false, 'Không cần phơi cả anon key khi đã dùng SSR cookie');
  assert.equal('facebookAppId' in cfgOut, false, 'Đã loại bỏ hoàn toàn Facebook OAuth');
}

// =============================================================================
// 2. MẬT KHẨU >= 10 KÝ TỰ + CHỐNG CHỨA EMAIL/USERNAME + CHẶN MẬT KHẨU BỊ LỘ (HIBP)
// =============================================================================
_resetMemoryRateLimits();
{
  // 8 hoặc 9 ký tự phải bị từ chối (chuẩn mới >= 10 ký tự)
  const short9 = await callAuth({
    body: { action: 'register', email: 'new1@example.com', password: ' Abc12345'.trim() }
  });
  assert.equal(short9.status, 400);
  assert.ok(short9.body.error.includes('10 ký tự'));

  // Chứa phần tên email phải bị từ chối
  const hasEmailName = await callAuth({
    body: { action: 'register', email: 'minhanh@example.com', password: 'minhanh2026!' }
  });
  assert.equal(hasEmailName.status, 400);

  // Mật khẩu bị lộ trong HIBP phải bị từ chối & không lộ mật khẩu ra mạng
  hibpQueries = [];
  const leaked = await callAuth({
    body: { action: 'register', email: 'safeuser@example.com', password: LEAKED_PASS }
  });
  assert.equal(leaked.status, 400);
  assert.ok(leaked.body.error.includes('rò rỉ'));
  assert.deepEqual(hibpQueries, [LEAKED_SHA1.slice(0, 5)]);
}

// =============================================================================
// 3. CHỐNG DÒ EMAIL (ANTI-ENUMERATION) KHI ĐĂNG KÝ & ĐĂNG NHẬP
// =============================================================================
_resetMemoryRateLimits();
{
  const regFirst = await callAuth({
    ip: '198.51.100.1',
    body: {
      action: 'register',
      email: 'hocvien1@example.com',
      password: STRONG_PASS_1,
      displayName: '<b>Học Viên 1</b>'
    }
  });
  assert.equal(regFirst.status, 200);
  assert.equal(regFirst.body.ok, true);
  assert.equal(regFirst.body.requiresEmailVerification, true);

  // Thử đăng ký lại ĐÚNG email đã tồn tại -> Phải trả về y hệt status 200 & thông báo chung!
  const regDuplicate = await callAuth({
    ip: '198.51.100.2',
    body: {
      action: 'register',
      email: 'hocvien1@example.com',
      password: STRONG_PASS_2
    }
  });
  assert.equal(regDuplicate.status, 200);
  assert.equal(regDuplicate.body.message, regFirst.body.message, 'Không được tiết lộ email đã đăng ký!');

  // Chưa xác minh email -> Đăng nhập phải bị từ chối bằng thông báo chung chung
  const loginUnconfirmed = await callAuth({
    ip: '198.51.100.3',
    body: { action: 'login', identifier: 'hocvien1@example.com', password: STRONG_PASS_1 }
  });
  const loginWrongEmail = await callAuth({
    ip: '198.51.100.4',
    body: { action: 'login', identifier: 'khongtontai@example.com', password: STRONG_PASS_1 }
  });
  assert.equal(loginUnconfirmed.status, 401);
  assert.equal(loginWrongEmail.status, 401);
  assert.equal(loginUnconfirmed.body.error, 'Email hoặc mật khẩu không đúng.');
  assert.equal(loginWrongEmail.body.error, loginUnconfirmed.body.error);
}

// =============================================================================
// 4. KHỞI TẠO TÀI KHOẢN MẪU `chotieu`, COOKIE httpOnly + CHỐNG CSRF + KHÓA TÀI KHOẢN
// =============================================================================
_resetMemoryRateLimits();
{
  const provisioned = await provisionSeedUser({
    supabaseUrl: SUPABASE_TEST_ORIGIN,
    serviceRoleKey: 'service_role_secret_test_key',
    username: 'chotieu',
    email: 'tieule2k5+chotieu@gmail.com',
    password: STRONG_PASS_1,
    displayName: 'Chợ Tiêu'
  });
  assert.equal(provisioned.ok, true);
  assert.equal(provisioned.username, 'chotieu');

  // Đăng nhập bằng tên đăng nhập `chotieu`
  const jar = createCookieJar();
  const loginOk = await callAuth({
    ip: '198.51.100.10',
    jar,
    body: { action: 'login', identifier: 'chotieu', password: STRONG_PASS_1 }
  });
  assert.equal(loginOk.status, 200);
  assert.equal(loginOk.body.ok, true);
  assert.equal(loginOk.body.user.username, 'chotieu');
  assert.ok(jar.size() > 0, 'Phải ghi cookie phiên đăng nhập');

  // Kiểm tra TẤT CẢ cookie được set đều có cờ HttpOnly, Secure, SameSite=Lax
  for (const rawCookie of jar.rawSetCookieHeaders) {
    assert.match(rawCookie, /HttpOnly/i, `Cookie thiếu cờ HttpOnly: ${rawCookie}`);
    assert.match(rawCookie, /Secure/i, `Cookie thiếu cờ Secure: ${rawCookie}`);
    assert.match(rawCookie, /SameSite=Lax/i, `Cookie thiếu SameSite=Lax: ${rawCookie}`);
  }

  // Khôi phục phiên từ cookie httpOnly qua GET /api/auth?action=session
  const sessRes = await callAuth({ method: 'GET', url: '/api/auth?action=session', jar });
  assert.equal(sessRes.status, 200);
  assert.equal(sessRes.body.authenticated, true);
  assert.equal(sessRes.body.user.username, 'chotieu');

  // Chặn tấn công CSRF từ domain lạ khi trình duyệt tự đính kèm cookie
  const csrfAttack = await callAuth({
    origin: 'https://evil-attacker.example.com',
    jar,
    body: { action: 'logout-all' }
  });
  assert.equal(csrfAttack.status, 403, 'Phải chặn request ghi từ Origin lạ (CSRF)!');

  // Đổi mật khẩu thành công (mật khẩu mới >= 10 ký tự)
  const chPw = await callAuth({
    ip: '198.51.100.11',
    jar,
    body: { action: 'change-password', currentPassword: STRONG_PASS_1, newPassword: STRONG_PASS_2 }
  });
  assert.equal(chPw.status, 200);

  // Đăng xuất khỏi mọi thiết bị (global signout) -> xóa sạch cookie
  const logoutAll = await callAuth({
    jar,
    body: { action: 'logout-all' }
  });
  assert.equal(logoutAll.status, 200);
  assert.equal(jar.size(), 0, 'Cookie phải bị xóa sạch sau khi đăng xuất');

  // Khóa tài khoản (is_banned = true) -> cấm đăng nhập ngay cả khi đúng mật khẩu!
  dbProfiles.get(provisioned.userId).is_banned = true;
  const bannedLogin = await callAuth({
    ip: '198.51.100.12',
    body: { action: 'login', identifier: 'chotieu', password: STRONG_PASS_2 }
  });
  assert.equal(bannedLogin.status, 403);
}

// =============================================================================
// 5. CAPTCHA TURNSTILE & RATE LIMIT CHỐNG SPAM
// =============================================================================
_resetMemoryRateLimits();
{
  process.env.TURNSTILE_SECRET_KEY = 'turnstile_secret_for_test';
  const noCaptcha = await callAuth({
    ip: '198.51.100.50',
    body: { action: 'forgot-password', email: 'tieule2k5@gmail.com', captchaToken: '' }
  });
  assert.equal(noCaptcha.status, 400);
  assert.ok(noCaptcha.body.error.includes('CAPTCHA'));

  const okCaptcha = await callAuth({
    ip: '198.51.100.50',
    body: { action: 'forgot-password', email: 'tieule2k5@gmail.com', captchaToken: 'valid_turnstile_token' }
  });
  assert.equal(okCaptcha.status, 200);
  delete process.env.TURNSTILE_SECRET_KEY;

  // Bắn liên tiếp 6 request đăng ký từ cùng 1 IP -> lần thứ 6 phải bị chặn 429
  _resetMemoryRateLimits();
  let lastStatus = 200;
  for (let i = 0; i < 6; i++) {
    const r = await callAuth({
      ip: '198.51.100.99',
      body: { action: 'register', email: `spam${i}@example.com`, password: STRONG_PASS_1 }
    });
    lastStatus = r.status;
  }
  assert.equal(lastStatus, 429, 'Rate limit phải chặn spam đăng ký ở ngưỡng 5 lượt/15 phút!');
}

// =============================================================================
// 6. KIỂM TRA CẤU TRÚC FILE MIGRATION SQL & RLS TỰ ĐỘNG
// =============================================================================
{
  const sql = fs.readFileSync('supabase/migrations/20261201000000_phase1_security_auth_rls.sql', 'utf8');
  assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS public.admin_users'), 'Phải có bảng admin_users');
  assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS public.admin_audit_log'), 'Phải có bảng admin_audit_log');
  assert.ok(sql.includes('BEFORE UPDATE OR DELETE ON public.admin_audit_log'), 'admin_audit_log phải cấm sửa/xóa');
  assert.ok(sql.includes("COALESCE(auth.jwt()->>'aal', '') = 'aal2'"), 'Policy Admin phải bắt buộc MFA aal2');
  assert.ok(sql.includes('ENABLE ROW LEVEL SECURITY'), 'Phải bật RLS cho toàn bộ bảng');
}

console.log('✅ ALL PHASE 1 AUTH, COOKIE HTTPONLY, CAPTCHA, RATE-LIMIT & RLS CHECKS PASSED!');
