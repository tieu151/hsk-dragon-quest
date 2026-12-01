// HSK Dragon Quest — API Xác thực Bảo mật Phía Máy Chủ (Supabase Auth + @supabase/ssr httpOnly Cookies)
import {
  registerSchema,
  loginSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  changePasswordSchema,
  logoutSchema,
  passwordContainsIdentifier,
  formatZodError
} from '../lib/schemas.js';
import {
  getClientIp,
  getSiteUrl,
  verifyCsrfOrigin,
  checkRateLimit,
  checkLeakedPassword,
  verifyTurnstileCaptcha,
  parseJsonBody
} from '../lib/security.js';
import {
  getSupabaseEnv,
  createSupabaseSsrClient,
  createSupabaseAdminClient,
  clearAllSupabaseCookies
} from '../lib/supabase-server.js';

const GENERIC_LOGIN_ERROR = 'Email hoặc mật khẩu không đúng.';
const GENERIC_RATE_LIMIT_ERROR = 'Bạn thao tác quá nhiều lần. Vui lòng đợi vài phút rồi thử lại.';
const SERVICE_NOT_READY_ERROR =
  'Máy chủ xác thực chưa được cấu hình đầy đủ (SUPABASE_URL / SUPABASE_ANON_KEY). Vui lòng liên hệ quản trị viên.';

function sendRedirect(res, location) {
  res.setHeader('Location', location);
  res.statusCode = 302;
  if (typeof res.end === 'function') res.end();
  return res;
}

function getQueryParams(req) {
  if (req.query && typeof req.query === 'object') return req.query;
  try {
    const u = new URL(req.url || '/', 'http://localhost');
    return Object.fromEntries(u.searchParams.entries());
  } catch {
    return {};
  }
}

function toSafeClientUser(authUser, profileRow = null) {
  if (!authUser) return null;
  const username =
    profileRow?.username ||
    authUser.user_metadata?.username ||
    (authUser.email ? authUser.email.split('@')[0] : 'hocvien');
  return {
    id: authUser.id,
    email: profileRow?.email || authUser.email || '',
    username,
    displayName:
      profileRow?.display_name ||
      authUser.user_metadata?.display_name ||
      username,
    avatar: profileRow?.avatar_url || authUser.user_metadata?.avatar_url || '🐼',
    migratedFromLocal: Boolean(profileRow?.migrated_from_local),
    createdAt: profileRow?.created_at || authUser.created_at || null
  };
}

async function handleGetSession(req, res) {
  const supabase = createSupabaseSsrClient(req, res);
  if (!supabase) {
    return res.status(200).json({ ok: true, authReady: false, authenticated: false, user: null });
  }

  const { data: userData, error: userErr } = await supabase.auth.getUser();
  if (userErr || !userData?.user) {
    return res.status(200).json({ ok: true, authReady: true, authenticated: false, user: null });
  }

  const authUser = userData.user;
  const { data: profile } = await supabase
    .from('profiles')
    .select('id, email, username, display_name, avatar_url, is_banned, deleted_at, migrated_from_local, last_seen_at, created_at')
    .eq('id', authUser.id)
    .maybeSingle();

  if (profile?.is_banned || profile?.deleted_at) {
    await supabase.auth.signOut();
    clearAllSupabaseCookies(req, res);
    return res.status(403).json({
      ok: false,
      authenticated: false,
      banned: Boolean(profile?.is_banned),
      error: 'Tài khoản này đã bị khóa hoặc đang trong thời gian chờ xóa.'
    });
  }

  // Cập nhật last_seen_at tối đa mỗi 5 phút 1 lần để giảm tải ghi DB
  const lastSeenMs = profile?.last_seen_at ? Date.parse(profile.last_seen_at) : 0;
  if (!lastSeenMs || Date.now() - lastSeenMs > 5 * 60 * 1000) {
    await supabase
      .from('profiles')
      .update({ last_seen_at: new Date().toISOString() })
      .eq('id', authUser.id);
  }

  return res.status(200).json({
    ok: true,
    authReady: true,
    authenticated: true,
    user: toSafeClientUser(authUser, profile)
  });
}

async function handleGetOAuthStart(req, res, query, ip) {
  const adminClient = createSupabaseAdminClient();
  const allowed = await checkRateLimit(adminClient, `oauth:${ip}`, 15, 10 * 60);
  if (!allowed) {
    return sendRedirect(res, '/?auth_error=rate_limit');
  }

  const provider = String(query.provider || '').toLowerCase();
  if (provider !== 'google') {
    return res.status(400).json({ ok: false, error: 'Chỉ hỗ trợ đăng nhập qua Google.' });
  }

  const supabase = createSupabaseSsrClient(req, res);
  if (!supabase) {
    return sendRedirect(res, '/?auth_error=server_not_configured');
  }

  const siteUrl = getSiteUrl(req);
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: `${siteUrl}/api/auth?action=callback`,
      queryParams: { prompt: 'select_account' }
    }
  });

  if (error || !data?.url) {
    return sendRedirect(res, '/?auth_error=oauth_unavailable');
  }

  return sendRedirect(res, data.url);
}

async function handleGetCallback(req, res, query) {
  const supabase = createSupabaseSsrClient(req, res);
  if (!supabase) {
    return sendRedirect(res, '/?auth_error=server_not_configured');
  }

  const code = String(query.code || '').trim();
  const tokenHash = String(query.token_hash || '').trim();
  const otpType = String(query.type || '').trim();
  const nextMode = String(query.next || '').trim();

  let authError = null;
  if (code) {
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    authError = error;
  } else if (tokenHash && otpType) {
    const { error } = await supabase.auth.verifyOtp({
      token_hash: tokenHash,
      type: otpType
    });
    authError = error;
  } else {
    return sendRedirect(res, '/?auth_error=invalid_callback');
  }

  if (authError) {
    clearAllSupabaseCookies(req, res);
    return sendRedirect(res, '/?auth_error=expired_or_invalid_link');
  }

  const { data: userData } = await supabase.auth.getUser();
  if (userData?.user) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('is_banned, deleted_at')
      .eq('id', userData.user.id)
      .maybeSingle();

    if (profile?.is_banned || profile?.deleted_at) {
      await supabase.auth.signOut();
      clearAllSupabaseCookies(req, res);
      return sendRedirect(res, '/?auth_error=account_locked');
    }

    await supabase
      .from('profiles')
      .update({ last_seen_at: new Date().toISOString() })
      .eq('id', userData.user.id);
  }

  if (otpType === 'recovery' || nextMode === 'reset-password') {
    return sendRedirect(res, '/?auth_mode=reset-password');
  }
  return sendRedirect(res, '/?auth_verified=1');
}

async function handlePostRegister(req, res, rawBody, ip) {
  const parsed = registerSchema.safeParse(rawBody);
  if (!parsed.success) {
    return res.status(400).json({ ok: false, error: formatZodError(parsed.error) });
  }
  const input = parsed.data;
  const adminClient = createSupabaseAdminClient();

  const ipOk = await checkRateLimit(adminClient, `reg:ip:${ip}`, 5, 15 * 60);
  const emailOk = await checkRateLimit(adminClient, `reg:em:${input.email}`, 3, 15 * 60);
  if (!ipOk || !emailOk) {
    return res.status(429).json({ ok: false, error: GENERIC_RATE_LIMIT_ERROR });
  }

  const captcha = await verifyTurnstileCaptcha(input.captchaToken, ip);
  if (!captcha.ok) {
    return res.status(400).json({ ok: false, error: captcha.error });
  }

  const leakCheck = await checkLeakedPassword(input.password);
  if (leakCheck.leaked) {
    return res.status(400).json({
      ok: false,
      error:
        'Mật khẩu này đã xuất hiện trong cơ sở dữ liệu mật khẩu bị rò rỉ công khai. Vui lòng chọn mật khẩu khác an toàn hơn.'
    });
  }

  const supabase = createSupabaseSsrClient(req, res);
  if (!supabase) {
    return res.status(503).json({ ok: false, error: SERVICE_NOT_READY_ERROR });
  }

  const siteUrl = getSiteUrl(req);
  const displayName = input.displayName || input.username || input.email.split('@')[0];

  const { data, error } = await supabase.auth.signUp({
    email: input.email,
    password: input.password,
    options: {
      emailRedirectTo: `${siteUrl}/api/auth?action=callback`,
      data: {
        display_name: displayName,
        ...(input.username ? { username: input.username } : {}),
        avatar_url: input.avatar
      }
    }
  });

  // Bắt buộc xác minh email: nếu Supabase cấu hình sai trả về session sớm khi chưa confirm email thì xóa ngay
  if (data?.session && !data?.user?.email_confirmed_at) {
    await supabase.auth.signOut();
    clearAllSupabaseCookies(req, res);
  }

  // CHỐNG DÒ EMAIL (Anti-Enumeration):
  // Dù email đã tồn tại hay vừa tạo mới, luôn trả về cùng 1 thông báo thành công chung chung!
  if (error) {
    const lowMsg = String(error.message || '').toLowerCase();
    const isAlreadyRegistered =
      lowMsg.includes('already') ||
      lowMsg.includes('exists') ||
      error.code === 'user_already_exists' ||
      error.status === 422;

    if (!isAlreadyRegistered) {
      if (error.status === 429 || lowMsg.includes('rate limit')) {
        return res.status(429).json({ ok: false, error: GENERIC_RATE_LIMIT_ERROR });
      }
      return res.status(400).json({
        ok: false,
        error: 'Không thể xử lý đăng ký lúc này. Vui lòng kiểm tra lại thông tin và thử lại.'
      });
    }
  }

  return res.status(200).json({
    ok: true,
    requiresEmailVerification: true,
    message:
      'Nếu địa chỉ email hợp lệ, chúng tôi đã gửi liên kết xác minh tới hộp thư của bạn. Vui lòng mở email (kiểm tra cả mục Spam/Quảng cáo) và bấm xác nhận trước khi đăng nhập.'
  });
}

async function handlePostLogin(req, res, rawBody, ip) {
  const parsed = loginSchema.safeParse(rawBody);
  if (!parsed.success) {
    return res.status(400).json({ ok: false, error: GENERIC_LOGIN_ERROR });
  }
  const { identifier, password, captchaToken } = parsed.data;
  const adminClient = createSupabaseAdminClient();

  const ipOk = await checkRateLimit(adminClient, `login:ip:${ip}`, 8, 10 * 60);
  const idOk = await checkRateLimit(adminClient, `login:id:${identifier}`, 5, 10 * 60);
  if (!ipOk || !idOk) {
    return res.status(429).json({ ok: false, error: GENERIC_RATE_LIMIT_ERROR });
  }

  const captcha = await verifyTurnstileCaptcha(captchaToken, ip);
  if (!captcha.ok) {
    return res.status(400).json({ ok: false, error: captcha.error });
  }

  const supabase = createSupabaseSsrClient(req, res);
  if (!supabase) {
    return res.status(503).json({ ok: false, error: SERVICE_NOT_READY_ERROR });
  }

  // Cho phép đăng nhập bằng Email hoặc Username (VD: chotieu) mà không tiết lộ tài khoản tồn tại
  let resolvedEmail = identifier;
  if (!identifier.includes('@')) {
    let foundEmail = null;
    if (adminClient) {
      const { data } = await adminClient.rpc('rpc_resolve_login_email', {
        p_identifier: identifier
      });
      if (data && typeof data === 'string') {
        foundEmail = data.trim().toLowerCase();
      }
    }
    // Dùng email giả định nếu không tìm thấy username để vẫn chạy qua GoTrue (tránh lộ timing & lỗi khác biệt)
    resolvedEmail = foundEmail || 'nonexistent_account_check@invalid.local';
  }

  const { data, error } = await supabase.auth.signInWithPassword({
    email: resolvedEmail,
    password
  });

  if (error || !data?.user) {
    clearAllSupabaseCookies(req, res);
    return res.status(401).json({ ok: false, error: GENERIC_LOGIN_ERROR });
  }

  if (!data.user.email_confirmed_at) {
    await supabase.auth.signOut();
    clearAllSupabaseCookies(req, res);
    return res.status(401).json({ ok: false, error: GENERIC_LOGIN_ERROR });
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('id, email, username, display_name, avatar_url, is_banned, deleted_at, migrated_from_local, created_at')
    .eq('id', data.user.id)
    .maybeSingle();

  if (profile?.is_banned || profile?.deleted_at) {
    await supabase.auth.signOut();
    clearAllSupabaseCookies(req, res);
    return res.status(403).json({
      ok: false,
      error: 'Tài khoản này hiện đang bị khóa hoặc đã yêu cầu xóa.'
    });
  }

  await supabase
    .from('profiles')
    .update({ last_seen_at: new Date().toISOString() })
    .eq('id', data.user.id);

  return res.status(200).json({
    ok: true,
    user: toSafeClientUser(data.user, profile)
  });
}

async function handlePostForgotPassword(req, res, rawBody, ip) {
  const parsed = forgotPasswordSchema.safeParse(rawBody);
  if (!parsed.success) {
    return res.status(400).json({ ok: false, error: formatZodError(parsed.error) });
  }
  const { email, captchaToken } = parsed.data;
  const adminClient = createSupabaseAdminClient();

  const ipOk = await checkRateLimit(adminClient, `forgot:ip:${ip}`, 4, 15 * 60);
  const emOk = await checkRateLimit(adminClient, `forgot:em:${email}`, 2, 15 * 60);
  if (!ipOk || !emOk) {
    return res.status(429).json({ ok: false, error: GENERIC_RATE_LIMIT_ERROR });
  }

  const captcha = await verifyTurnstileCaptcha(captchaToken, ip);
  if (!captcha.ok) {
    return res.status(400).json({ ok: false, error: captcha.error });
  }

  const supabase = createSupabaseSsrClient(req, res);
  if (!supabase) {
    return res.status(503).json({ ok: false, error: SERVICE_NOT_READY_ERROR });
  }

  const siteUrl = getSiteUrl(req);
  await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: `${siteUrl}/api/auth?action=callback&next=reset-password`
  });

  // Luôn trả thông báo chung chung dù email có trong hệ thống hay không
  return res.status(200).json({
    ok: true,
    message:
      'Nếu địa chỉ email này đã đăng ký, chúng tôi đã gửi liên kết đặt lại mật khẩu vào hộp thư của bạn.'
  });
}

async function handlePostResetPassword(req, res, rawBody, ip) {
  const parsed = resetPasswordSchema.safeParse(rawBody);
  if (!parsed.success) {
    return res.status(400).json({ ok: false, error: formatZodError(parsed.error) });
  }
  const { newPassword } = parsed.data;
  const adminClient = createSupabaseAdminClient();

  const ipOk = await checkRateLimit(adminClient, `resetpw:ip:${ip}`, 6, 15 * 60);
  if (!ipOk) {
    return res.status(429).json({ ok: false, error: GENERIC_RATE_LIMIT_ERROR });
  }

  const supabase = createSupabaseSsrClient(req, res);
  if (!supabase) {
    return res.status(503).json({ ok: false, error: SERVICE_NOT_READY_ERROR });
  }

  const { data: userData, error: userErr } = await supabase.auth.getUser();
  if (userErr || !userData?.user) {
    return res.status(401).json({
      ok: false,
      error: 'Liên kết đặt lại mật khẩu đã hết hạn hoặc không hợp lệ. Vui lòng yêu cầu gửi lại email.'
    });
  }

  if (passwordContainsIdentifier(newPassword, userData.user.email, userData.user.user_metadata?.username)) {
    return res.status(400).json({
      ok: false,
      error: 'Mật khẩu mới không được chứa tên đăng nhập hoặc phần tên email của bạn.'
    });
  }

  const leakCheck = await checkLeakedPassword(newPassword);
  if (leakCheck.leaked) {
    return res.status(400).json({
      ok: false,
      error: 'Mật khẩu này đã từng bị lộ trên Internet. Vui lòng chọn mật khẩu khác an toàn hơn.'
    });
  }

  const { error: updErr } = await supabase.auth.updateUser({ password: newPassword });
  if (updErr) {
    return res.status(400).json({
      ok: false,
      error: 'Không thể cập nhật mật khẩu mới (mật khẩu mới phải khác mật khẩu cũ).'
    });
  }

  return res.status(200).json({ ok: true, message: 'Đã đặt lại mật khẩu thành công!' });
}

async function handlePostChangePassword(req, res, rawBody, ip) {
  const parsed = changePasswordSchema.safeParse(rawBody);
  if (!parsed.success) {
    return res.status(400).json({ ok: false, error: formatZodError(parsed.error) });
  }
  const { currentPassword, newPassword } = parsed.data;
  const adminClient = createSupabaseAdminClient();

  const ipOk = await checkRateLimit(adminClient, `chpw:ip:${ip}`, 8, 15 * 60);
  if (!ipOk) {
    return res.status(429).json({ ok: false, error: GENERIC_RATE_LIMIT_ERROR });
  }

  const supabase = createSupabaseSsrClient(req, res);
  if (!supabase) {
    return res.status(503).json({ ok: false, error: SERVICE_NOT_READY_ERROR });
  }

  const { data: userData, error: userErr } = await supabase.auth.getUser();
  if (userErr || !userData?.user?.email) {
    return res.status(401).json({ ok: false, error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' });
  }

  if (passwordContainsIdentifier(newPassword, userData.user.email, userData.user.user_metadata?.username)) {
    return res.status(400).json({
      ok: false,
      error: 'Mật khẩu mới không được chứa tên đăng nhập hoặc phần tên email của bạn.'
    });
  }

  const leakCheck = await checkLeakedPassword(newPassword);
  if (leakCheck.leaked) {
    return res.status(400).json({
      ok: false,
      error: 'Mật khẩu mới đã từng xuất hiện trong cơ sở dữ liệu lộ mật khẩu. Vui lòng chọn mật khẩu khác.'
    });
  }

  // Xác minh mật khẩu hiện tại trước khi đổi
  const env = getSupabaseEnv();
  const verifyRes = await fetch(`${env.url}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: {
      apikey: env.anonKey,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ email: userData.user.email, password: currentPassword })
  });
  if (!verifyRes.ok) {
    return res.status(403).json({ ok: false, error: 'Mật khẩu hiện tại không chính xác.' });
  }

  const { error: updErr } = await supabase.auth.updateUser({ password: newPassword });
  if (updErr) {
    return res.status(400).json({ ok: false, error: 'Không thể cập nhật mật khẩu lúc này. Vui lòng thử lại.' });
  }

  return res.status(200).json({ ok: true, message: 'Đã cập nhật mật khẩu thành công!' });
}

async function handlePostLogout(req, res, rawBody) {
  const parsed = logoutSchema.safeParse(rawBody);
  if (!parsed.success) {
    return res.status(400).json({ ok: false, error: 'Yêu cầu đăng xuất không hợp lệ.' });
  }
  const scope = parsed.data.action === 'logout-all' ? 'global' : 'local';
  const supabase = createSupabaseSsrClient(req, res);
  if (supabase) {
    try {
      await supabase.auth.signOut({ scope });
    } catch {
      // Vẫn tiếp tục xóa cookie phía trình duyệt
    }
  }
  clearAllSupabaseCookies(req, res);
  return res.status(200).json({
    ok: true,
    scope,
    message: scope === 'global' ? 'Đã đăng xuất khỏi tất cả thiết bị.' : 'Đã đăng xuất.'
  });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const ip = getClientIp(req);

  try {
    if (req.method === 'GET') {
      const query = getQueryParams(req);
      const action = String(query.action || 'session');
      if (action === 'session') return await handleGetSession(req, res);
      if (action === 'oauth') return await handleGetOAuthStart(req, res, query, ip);
      if (action === 'callback') return await handleGetCallback(req, res, query);
      return res.status(400).json({ ok: false, error: 'Action GET không hợp lệ.' });
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ ok: false, error: 'Phương thức không được phép.' });
    }

    const csrf = verifyCsrfOrigin(req);
    if (!csrf.ok) {
      return res.status(403).json({ ok: false, error: csrf.error });
    }

    const bodyCheck = parseJsonBody(req, 32 * 1024);
    if (!bodyCheck.ok) {
      return res.status(bodyCheck.status).json({ ok: false, error: bodyCheck.error });
    }
    const rawBody = bodyCheck.data;

    switch (rawBody?.action) {
      case 'register':
        return await handlePostRegister(req, res, rawBody, ip);
      case 'login':
        return await handlePostLogin(req, res, rawBody, ip);
      case 'forgot-password':
        return await handlePostForgotPassword(req, res, rawBody, ip);
      case 'reset-password':
        return await handlePostResetPassword(req, res, rawBody, ip);
      case 'change-password':
        return await handlePostChangePassword(req, res, rawBody, ip);
      case 'logout':
      case 'logout-all':
        return await handlePostLogout(req, res, rawBody);
      default:
        return res.status(400).json({ ok: false, error: 'Thao tác xác thực không hợp lệ.' });
    }
  } catch {
    return res.status(500).json({
      ok: false,
      error: 'Hệ thống đang bận xử lý. Vui lòng thử lại sau giây lát.'
    });
  }
}
