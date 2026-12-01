// HSK Dragon Quest — Client Dịch vụ Xác thực Bảo mật
// - KHÔNG lưu mật khẩu, token hay tài khoản giả trong localStorage.
// - Mọi phiên đăng nhập do máy chủ quản lý bằng Cookie httpOnly, Secure, SameSite=Lax (@supabase/ssr).
// - Tự động dọn sạch toàn bộ khóa lưu trữ mật khẩu cũ không an toàn trên trình duyệt.

import {
  MIN_PASSWORD,
  MAX_PASSWORD,
  normalizeUsername,
  validateEmail,
  validateUsername,
  validateNewPassword,
  scorePassword
} from '../validation/client-schemas.js';

export {
  MIN_PASSWORD,
  MAX_PASSWORD,
  normalizeUsername,
  validateEmail,
  validateUsername,
  validateNewPassword,
  scorePassword
};

// Danh sách các khóa localStorage cũ không an toàn cần xóa vĩnh viễn ngay khi khởi động
const DEPRECATED_INSECURE_STORAGE_KEYS = [
  'panda_hsk_auth_vault_v2',
  'panda_hsk_active_session_v2',
  'panda_hsk_oauth_client_ids_v1',
  'panda_hsk_supabase_auth'
];

let cachedPublicConfig = null;

/**
 * Xóa bỏ vĩnh viễn dữ liệu tài khoản/mật khẩu dạng thường cũ trong localStorage.
 */
export function purgeInsecureLegacyAuthKeys() {
  if (typeof localStorage === 'undefined') return;
  try {
    for (const key of DEPRECATED_INSECURE_STORAGE_KEYS) {
      localStorage.removeItem(key);
    }
    // Dọn các bộ đệm tài khoản giả uid_* của Zero-Config Vault cũ
    const toRemove = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('panda_hsk_cloud_cache_v1_uid_')) {
        toRemove.push(k);
      }
    }
    toRemove.forEach((k) => localStorage.removeItem(k));
  } catch {
    // Bỏ qua nếu trình duyệt chặn storage ở chế độ riêng tư nghiêm ngặt
  }
}

purgeInsecureLegacyAuthKeys();

export function extractUsernameFromUser(user) {
  if (!user) return '';
  if (user.username) return user.username;
  if (user.user_metadata?.username) return user.user_metadata.username;
  if (user.email) return user.email.split('@')[0];
  return 'hocvien';
}

export async function getPublicAuthConfig(forceReload = false) {
  if (cachedPublicConfig && !forceReload) return cachedPublicConfig;
  try {
    const res = await fetch('./api/config', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store'
    });
    const data = await res.json().catch(() => ({}));
    cachedPublicConfig = {
      authReady: Boolean(data?.authReady),
      turnstileSiteKey: String(data?.turnstileSiteKey || '').trim(),
      googleOAuthEnabled: Boolean(data?.googleOAuthEnabled),
      missing: Array.isArray(data?.missing) ? data.missing : []
    };
    return cachedPublicConfig;
  } catch {
    return {
      authReady: false,
      turnstileSiteKey: '',
      googleOAuthEnabled: false,
      missing: []
    };
  }
}

async function postAuthAction(action, payload = {}) {
  try {
    const res = await fetch('./api/auth', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...payload })
    });
    const body = await res.json().catch(() => ({}));
    return {
      ...body,
      status: res.status,
      ok: res.ok && body.ok !== false
    };
  } catch {
    return {
      ok: false,
      status: 0,
      error: 'Không thể kết nối máy chủ. Vui lòng kiểm tra kết nối mạng và thử lại.'
    };
  }
}

export async function getRestoredUserSession() {
  purgeInsecureLegacyAuthKeys();
  try {
    const res = await fetch('./api/auth?action=session', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store'
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.authenticated && data?.user) {
      return data.user;
    }
    return null;
  } catch {
    return null;
  }
}

export function startGoogleOAuthRedirect() {
  if (typeof window !== 'undefined') {
    window.location.assign('./api/auth?action=oauth&provider=google');
  }
}

export async function authRegister({
  email,
  password,
  username = '',
  displayName = '',
  avatar = '🐼',
  captchaToken = '',
  website = ''
}) {
  if (website) return { ok: false, error: 'Yêu cầu không hợp lệ.' };

  const emailCheck = validateEmail(email);
  if (!emailCheck.ok) return emailCheck;

  const userCheck = validateUsername(username, { allowEmpty: true });
  if (!userCheck.ok) return userCheck;

  const passCheck = validateNewPassword(password, {
    username: userCheck.username,
    email: emailCheck.email
  });
  if (!passCheck.ok) return passCheck;

  const cleanName = String(displayName || '')
    .replace(/[<>"'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);

  return postAuthAction('register', {
    email: emailCheck.email,
    password,
    ...(userCheck.username ? { username: userCheck.username } : {}),
    displayName: cleanName,
    avatar,
    captchaToken,
    website
  });
}

export async function authLogin({ identifier, password, captchaToken = '' }) {
  const idClean = String(identifier || '').trim().toLowerCase().replace(/^@+/, '');
  if (!idClean) return { ok: false, error: 'Vui lòng nhập email hoặc tên đăng nhập.' };
  if (!password) return { ok: false, error: 'Vui lòng nhập mật khẩu.' };

  return postAuthAction('login', {
    identifier: idClean,
    password,
    captchaToken
  });
}

export async function authForgotPassword({ email, captchaToken = '' }) {
  const emailCheck = validateEmail(email);
  if (!emailCheck.ok) return emailCheck;
  return postAuthAction('forgot-password', {
    email: emailCheck.email,
    captchaToken
  });
}

export async function authResetPassword({ newPassword }) {
  const passCheck = validateNewPassword(newPassword);
  if (!passCheck.ok) return passCheck;
  return postAuthAction('reset-password', { newPassword });
}

export async function authChangePassword(currentPassword, newPassword, currentUser = null) {
  if (!currentPassword) return { ok: false, error: 'Vui lòng nhập mật khẩu hiện tại.' };
  const passCheck = validateNewPassword(newPassword, {
    username: currentUser?.username || '',
    email: currentUser?.email || ''
  });
  if (!passCheck.ok) return passCheck;
  if (currentPassword === newPassword) {
    return { ok: false, error: 'Mật khẩu mới phải khác mật khẩu hiện tại.' };
  }
  return postAuthAction('change-password', { currentPassword, newPassword });
}

export async function authLogout() {
  return postAuthAction('logout');
}

export async function authLogoutAllDevices() {
  return postAuthAction('logout-all');
}

export async function fetchLeaderboard() {
  try {
    const res = await fetch('./api/progress?scope=leaderboard', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store'
    });
    const data = await res.json().catch(() => ({}));
    return Array.isArray(data?.leaderboard) ? data.leaderboard : [];
  } catch {
    return [];
  }
}

export async function exportUserCloudData() {
  try {
    const res = await fetch('./api/progress', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'export' })
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body?.ok) {
      return { ok: false, error: body?.error || 'Không thể xuất dữ liệu lúc này.' };
    }
    return { ok: true, data: body.data };
  } catch {
    return { ok: false, error: 'Lỗi kết nối khi xuất dữ liệu.' };
  }
}

export async function deleteAccountOnServer(password) {
  if (!password) return { ok: false, error: 'Vui lòng nhập mật khẩu hiện tại để xác nhận.' };
  try {
    const res = await fetch('./api/delete-account', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password })
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body?.ok) {
      return { ok: false, error: body?.error || 'Không thể xử lý yêu cầu xóa tài khoản.' };
    }
    return { ok: true, message: body.message, scheduledFor: body.scheduledFor };
  } catch {
    return { ok: false, error: 'Lỗi kết nối khi gửi yêu cầu xóa tài khoản.' };
  }
}
