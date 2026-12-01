import crypto from 'node:crypto';

const memoryBuckets = new Map();

export function _resetMemoryRateLimits() {
  memoryBuckets.clear();
}

export function getClientIp(req) {
  const realIp = String(req.headers?.['x-real-ip'] || '').trim();
  if (realIp) return realIp.slice(0, 64);
  const fwd = String(req.headers?.['x-forwarded-for'] || '')
    .split(',')[0]
    .trim();
  if (fwd) return fwd.slice(0, 64);
  return String(req.socket?.remoteAddress || '127.0.0.1').slice(0, 64);
}

export function isSecureRequest(req) {
  const proto = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (proto === 'https') return true;
  if (process.env.VERCEL === '1' || process.env.NODE_ENV === 'production') return true;
  return false;
}

export function getSiteUrl(req) {
  // Ưu tiên biến môi trường SITE_URL cố định trên Production để chống tấn công Host Header Poisoning
  const configured = String(process.env.SITE_URL || '').trim().replace(/\/+$/, '');
  if (configured && /^https?:\/\//i.test(configured)) {
    return configured;
  }
  const host = String(req.headers?.['x-forwarded-host'] || req.headers?.host || 'localhost:3000')
    .split(',')[0]
    .trim()
    .replace(/[^a-zA-Z0-9.\-:]/g, '');
  const scheme = isSecureRequest(req) ? 'https' : 'http';
  return `${scheme}://${host}`;
}

export function verifyCsrfOrigin(req) {
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return { ok: true };
  }

  const origin = String(req.headers?.origin || '').trim();
  const referer = String(req.headers?.referer || '').trim();
  // Cho phép test nội bộ không gửi Origin khi không có Cookie trình duyệt
  if (!origin && !referer) {
    const hasCookie = Boolean(req.headers?.cookie);
    if (!hasCookie) return { ok: true };
    return { ok: false, error: 'Yêu cầu bị từ chối do thiếu thông tin nguồn gốc (CSRF protection).' };
  }

  const candidateUrl = origin || referer;
  try {
    const parsed = new URL(candidateUrl);
    const expectedSite = new URL(getSiteUrl(req));
    const reqHost = String(req.headers?.['x-forwarded-host'] || req.headers?.host || '')
      .split(',')[0]
      .trim()
      .toLowerCase();

    if (
      parsed.host.toLowerCase() === expectedSite.host.toLowerCase() ||
      (reqHost && parsed.host.toLowerCase() === reqHost)
    ) {
      return { ok: true };
    }
  } catch {
    // URL không hợp lệ -> từ chối bên dưới
  }
  return { ok: false, error: 'Nguồn gốc yêu cầu không hợp lệ (CSRF protection).' };
}

function checkMemoryRateLimit(key, maxHits, windowSeconds) {
  const now = Date.now();
  const windowMs = Math.max(1, windowSeconds) * 1000;
  const cur = memoryBuckets.get(key);
  if (!cur || cur.resetAt <= now) {
    memoryBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  cur.count += 1;
  if (memoryBuckets.size > 5000) {
    for (const [k, v] of memoryBuckets) {
      if (v.resetAt <= now) memoryBuckets.delete(k);
    }
  }
  return cur.count <= maxHits;
}

/**
 * Giới hạn tần suất bền vững qua PostgreSQL (rpc_check_rate_limit),
 * tự động dự phòng bộ nhớ RAM trong môi trường unit test không nối DB.
 */
export async function checkRateLimit(adminClient, key, maxHits, windowSeconds) {
  const safeKey = String(key || 'global').slice(0, 190);
  if (adminClient) {
    try {
      const { data, error } = await adminClient.rpc('rpc_check_rate_limit', {
        p_bucket_key: safeKey,
        p_max_hits: maxHits,
        p_window_seconds: windowSeconds
      });
      if (!error && data && typeof data.allowed === 'boolean') {
        return data.allowed;
      }
    } catch {
      // Dự phòng sang bộ nhớ nếu RPC chưa chạy migration
    }
  }
  return checkMemoryRateLimit(safeKey, maxHits, windowSeconds);
}

/**
 * Kiểm tra mật khẩu bị lộ qua giao thức k-Anonymity của HaveIBeenPwned (miễn phí, không cần khóa).
 * Chỉ gửi 5 ký tự đầu của mã băm SHA-1, tuyệt đối KHÔNG gửi mật khẩu của người dùng ra ngoài.
 */
export async function checkLeakedPassword(password) {
  if (process.env.SKIP_HIBP_CHECK === '1') {
    return { leaked: false };
  }
  const sha1 = crypto.createHash('sha1').update(String(password), 'utf8').digest('hex').toUpperCase();
  const prefix = sha1.slice(0, 5);
  const suffix = sha1.slice(5);

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const res = await fetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
      headers: { 'Add-Padding': 'true', 'User-Agent': 'HSK-Dragon-Quest-Security-Check' },
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!res.ok) return { leaked: false };
    const text = await res.text();
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      const [hashSuffix, countStr] = line.split(':');
      if (hashSuffix && hashSuffix.trim().toUpperCase() === suffix) {
        const count = Number(countStr?.trim() || 0);
        if (count > 0) {
          return { leaked: true, count };
        }
      }
    }
    return { leaked: false };
  } catch {
    // Nếu dịch vụ HIBP bên ngoài phản hồi chậm, không làm gián đoạn đăng ký
    return { leaked: false };
  }
}

/**
 * Xác thực Cloudflare Turnstile CAPTCHA phía máy chủ khi đã cấu hình TURNSTILE_SECRET_KEY.
 */
export async function verifyTurnstileCaptcha(token, ip) {
  const secret = String(process.env.TURNSTILE_SECRET_KEY || '').trim();
  if (!secret) {
    // Khi môi trường dev chưa điền khóa Turnstile thì bỏ qua nhưng ghi cờ rõ ràng
    return { ok: true, bypassed: true };
  }
  const trimmedToken = String(token || '').trim();
  if (!trimmedToken) {
    return { ok: false, error: 'Vui lòng hoàn thành xác minh chống bot (CAPTCHA) trước khi tiếp tục.' };
  }

  try {
    const form = new URLSearchParams({
      secret,
      response: trimmedToken,
      remoteip: String(ip || '')
    });
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString()
    });
    if (!res.ok) {
      return { ok: false, error: 'Không thể xác minh CAPTCHA lúc này. Vui lòng thử lại.' };
    }
    const data = await res.json();
    if (!data?.success) {
      return { ok: false, error: 'Xác minh chống bot (CAPTCHA) không hợp lệ hoặc đã hết hạn. Vui lòng thử lại.' };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'Lỗi kết nối khi kiểm tra CAPTCHA. Vui lòng thử lại.' };
  }
}

export function parseJsonBody(req, maxBytes = 64 * 1024) {
  if (req.body && typeof req.body === 'object') {
    const rawLen = JSON.stringify(req.body).length;
    if (rawLen > maxBytes) {
      return { ok: false, status: 413, error: 'Dữ liệu gửi lên vượt quá kích thước cho phép.' };
    }
    return { ok: true, data: req.body };
  }
  if (typeof req.body === 'string') {
    if (Buffer.byteLength(req.body, 'utf8') > maxBytes) {
      return { ok: false, status: 413, error: 'Dữ liệu gửi lên vượt quá kích thước cho phép.' };
    }
    try {
      return { ok: true, data: req.body ? JSON.parse(req.body) : {} };
    } catch {
      return { ok: false, status: 400, error: 'Định dạng JSON không hợp lệ.' };
    }
  }
  return { ok: true, data: {} };
}
