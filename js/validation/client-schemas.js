// Bộ kiểm tra dữ liệu đầu vào phía trình duyệt (đồng bộ 100% quy tắc với Zod ở lib/schemas.js)

export const MIN_PASSWORD = 10;
export const MAX_PASSWORD = 72;

export const RESERVED_USERNAMES = new Set([
  'admin', 'administrator', 'root', 'support', 'system', 'panda', 'pandahsk',
  'moderator', 'mod', 'null', 'undefined', 'guest', 'khach', 'api', 'auth',
  'test', 'owner', 'staff', 'security', 'help', 'supabase', 'vercel'
]);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const USERNAME_RE = /^[a-z0-9_]{3,24}$/;

export function normalizeUsername(raw) {
  return String(raw || '').trim().toLowerCase().replace(/^@+/, '');
}

export function validateEmail(raw) {
  const email = String(raw || '').trim().toLowerCase();
  if (!email) return { ok: false, error: 'Vui lòng nhập địa chỉ email.' };
  if (email.length < 5 || email.length > 254 || !EMAIL_RE.test(email)) {
    return { ok: false, error: 'Địa chỉ email không đúng định dạng (VD: tenban@gmail.com).' };
  }
  return { ok: true, email };
}

export function validateUsername(raw, { allowEmpty = false } = {}) {
  const u = normalizeUsername(raw);
  if (!u) {
    return allowEmpty
      ? { ok: true, username: '' }
      : { ok: false, error: 'Vui lòng nhập tên đăng nhập.' };
  }
  if (!USERNAME_RE.test(u)) {
    return {
      ok: false,
      error: 'Tên đăng nhập dài 3–24 ký tự, chỉ gồm chữ thường không dấu (a-z), số (0-9) và gạch dưới (_).'
    };
  }
  if (RESERVED_USERNAMES.has(u)) {
    return { ok: false, error: 'Tên đăng nhập này được hệ thống giữ lại. Vui lòng chọn tên khác.' };
  }
  return { ok: true, username: u };
}

export function validateNewPassword(password, { username = '', email = '' } = {}) {
  const p = String(password || '');
  if (p.length < MIN_PASSWORD) {
    return { ok: false, error: `Mật khẩu cần tối thiểu ${MIN_PASSWORD} ký tự.` };
  }
  if (p.length > MAX_PASSWORD) {
    return { ok: false, error: `Mật khẩu tối đa ${MAX_PASSWORD} ký tự.` };
  }
  if (!/[A-Za-z]/.test(p) || !/\d/.test(p)) {
    return { ok: false, error: 'Mật khẩu cần bao gồm cả chữ cái và chữ số.' };
  }
  if (/^(.)\1+$/.test(p)) {
    return { ok: false, error: 'Mật khẩu không được lặp lại cùng một ký tự.' };
  }
  const lowPass = p.toLowerCase();
  const normU = normalizeUsername(username);
  if (normU.length >= 4 && lowPass.includes(normU)) {
    return { ok: false, error: 'Mật khẩu không được chứa tên đăng nhập của bạn.' };
  }
  const emailPrefix = String(email || '').split('@')[0].trim().toLowerCase();
  if (emailPrefix.length >= 4 && lowPass.includes(emailPrefix)) {
    return { ok: false, error: 'Mật khẩu không được chứa phần tên email của bạn.' };
  }
  return { ok: true };
}

export function scorePassword(password) {
  const p = String(password || '');
  if (!p) return { score: 0, label: '' };
  let score = 0;
  if (p.length >= MIN_PASSWORD) score++;
  if (p.length >= 14) score++;
  if (/[a-z]/.test(p) && /[A-Z]/.test(p)) score++;
  if (/\d/.test(p) && /[^A-Za-z0-9]/.test(p)) score++;
  if (p.length < MIN_PASSWORD || /^(.)\1+$/.test(p) || /^(1234567890|password|matkhau|qwertyuiop)/i.test(p)) {
    score = Math.min(score, 1);
  }
  const labels = ['Rất yếu', 'Yếu', 'Trung bình', 'Mạnh', 'Rất mạnh'];
  return { score, label: labels[score] };
}

export function validateLegacyStateClient(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Dữ liệu cục bộ không đúng cấu trúc.' };
  }
  const prof = raw.profile && typeof raw.profile === 'object' ? raw.profile : {};
  const xp = Math.max(0, Math.min(100000, Math.floor(Number(prof.xp) || 0)));
  const coins = Math.max(0, Math.min(50000, Math.floor(Number(prof.coins) || 0)));
  const streak = Math.max(0, Math.min(3650, Math.floor(Number(prof.streak) || 0)));
  const activeWorld = Math.max(1, Math.min(9, Math.floor(Number(prof.activeWorld) || 1)));

  const cleanSrs = {};
  if (raw.srs && typeof raw.srs === 'object' && !Array.isArray(raw.srs)) {
    let count = 0;
    for (const [word, rec] of Object.entries(raw.srs)) {
      if (count >= 2000) break;
      const w = String(word || '').trim();
      if (!w || w.length > 32 || !rec || typeof rec !== 'object') continue;
      cleanSrs[w] = {
        streak: Math.max(0, Math.min(100, Math.floor(Number(rec.streak) || 0))),
        reviews: Math.max(1, Math.min(1000, Math.floor(Number(rec.reviews) || 1))),
        lastReview: typeof rec.lastReview === 'string' ? rec.lastReview.slice(0, 10) : null
      };
      count++;
    }
  }

  const cleanDecks = [];
  if (Array.isArray(raw.customDecks)) {
    for (const d of raw.customDecks.slice(0, 30)) {
      if (!d || typeof d !== 'object') continue;
      const title = String(d.title || '').replace(/[<>"'`]/g, '').trim().slice(0, 120);
      if (!title) continue;
      const words = Array.isArray(d.words)
        ? d.words
            .slice(0, 500)
            .map((w) => ({
              hanzi: String(w?.hanzi || '').replace(/[<>"'`]/g, '').trim().slice(0, 32),
              pinyin: String(w?.pinyin || '').replace(/[<>"'`]/g, '').trim().slice(0, 80),
              meaning: String(w?.meaning || '').replace(/[<>"'`]/g, '').trim().slice(0, 200)
            }))
            .filter((w) => w.hanzi.length > 0)
        : [];
      cleanDecks.push({ id: String(d.id || Date.now()).slice(0, 64), title, words });
    }
  }

  return {
    ok: true,
    data: {
      profile: { xp, coins, streak, activeWorld },
      srs: cleanSrs,
      customDecks: cleanDecks
    }
  };
}
