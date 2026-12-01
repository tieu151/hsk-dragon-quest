import { createServerClient, parseCookieHeader, serializeCookieHeader } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';
import { isSecureRequest } from './security.js';

export function getSupabaseEnv() {
  const url = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const anonKey = String(process.env.SUPABASE_ANON_KEY || '').trim();
  const serviceRoleKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const turnstileSiteKey = String(process.env.TURNSTILE_SITE_KEY || '').trim();
  return {
    url,
    anonKey,
    serviceRoleKey,
    turnstileSiteKey,
    configured: Boolean(url && anonKey)
  };
}

function appendSetCookieHeaders(res, serializedCookies) {
  if (!serializedCookies.length || typeof res.setHeader !== 'function') return;
  const existing = typeof res.getHeader === 'function' ? res.getHeader('Set-Cookie') : undefined;
  const prevList = Array.isArray(existing) ? existing : existing ? [String(existing)] : [];
  res.setHeader('Set-Cookie', [...prevList, ...serializedCookies]);
}

/**
 * Tạo Supabase SSR Client đọc/ghi phiên đăng nhập hoàn toàn qua Cookie httpOnly, Secure, SameSite=Lax.
 * Mọi truy vấn qua client này đều chịu sự kiểm soát trực tiếp của PostgreSQL RLS theo JWT người dùng.
 */
export function createSupabaseSsrClient(req, res) {
  const env = getSupabaseEnv();
  if (!env.configured) return null;

  const secure = isSecureRequest(req);
  // Mảng đệm để các lời gọi getAll tiếp theo trong cùng 1 request thấy được cookie mới vừa set
  let requestCookies = parseCookieHeader(String(req.headers?.cookie || ''));

  return createServerClient(env.url, env.anonKey, {
    cookieOptions: {
      path: '/',
      sameSite: 'lax',
      httpOnly: true,
      secure
    },
    cookies: {
      getAll() {
        return requestCookies;
      },
      setAll(cookiesToSet) {
        const serialized = [];
        for (const { name, value, options } of cookiesToSet) {
          const safeOpts = {
            ...options,
            path: options?.path || '/',
            httpOnly: true,
            secure,
            sameSite: 'lax'
          };
          serialized.push(serializeCookieHeader(name, value, safeOpts));
          const idx = requestCookies.findIndex((c) => c.name === name);
          if (!value || safeOpts.maxAge === 0) {
            if (idx >= 0) requestCookies.splice(idx, 1);
          } else if (idx >= 0) {
            requestCookies[idx] = { name, value };
          } else {
            requestCookies.push({ name, value });
          }
        }
        appendSetCookieHeaders(res, serialized);
      }
    }
  });
}

/**
 * Xóa sạch toàn bộ cookie xác thực Supabase của trình duyệt trên phản hồi HTTP.
 */
export function clearAllSupabaseCookies(req, res) {
  const secure = isSecureRequest(req);
  const cookies = parseCookieHeader(String(req.headers?.cookie || ''));
  const toClear = cookies
    .filter((c) => c.name.startsWith('sb-'))
    .map((c) =>
      serializeCookieHeader(c.name, '', {
        path: '/',
        httpOnly: true,
        secure,
        sameSite: 'lax',
        maxAge: 0,
        expires: new Date(0)
      })
    );
  appendSetCookieHeaders(res, toClear);
}

/**
 * Tạo Supabase Service-Role Client CHỈ DÙNG Ở SERVER cho các tác vụ nội bộ được kiểm soát chặt:
 * - Gọi rpc_check_rate_limit
 * - Gọi rpc_resolve_login_email
 * - Khóa / xóa mềm tài khoản sau khi đã xác minh mật khẩu hoặc quyền Admin MFA.
 * Tuyệt đối không bao giờ truyền client hay khóa này ra trình duyệt!
 */
export function createSupabaseAdminClient() {
  const env = getSupabaseEnv();
  if (!env.url || !env.serviceRoleKey) return null;
  return createClient(env.url, env.serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false
    }
  });
}
