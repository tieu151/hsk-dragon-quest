// HSK Dragon Quest — Yêu cầu Xóa Tài Khoản An Toàn (Xóa mềm chờ 14 ngày, xác thực Cookie httpOnly)
import { z } from 'zod';
import { getClientIp, verifyCsrfOrigin, checkRateLimit, parseJsonBody } from '../lib/security.js';
import {
  getSupabaseEnv,
  createSupabaseSsrClient,
  createSupabaseAdminClient,
  clearAllSupabaseCookies
} from '../lib/supabase-server.js';

const deleteSchema = z
  .object({
    password: z.string().min(1, 'Vui lòng nhập mật khẩu hiện tại để xác nhận.').max(128)
  })
  .strict();

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Phương thức không được phép.' });
  }

  const csrf = verifyCsrfOrigin(req);
  if (!csrf.ok) {
    return res.status(403).json({ ok: false, error: csrf.error });
  }

  const bodyCheck = parseJsonBody(req, 8 * 1024);
  if (!bodyCheck.ok) {
    return res.status(bodyCheck.status).json({ ok: false, error: bodyCheck.error });
  }

  const parsed = deleteSchema.safeParse(bodyCheck.data);
  if (!parsed.success) {
    return res.status(400).json({ ok: false, error: parsed.error.issues[0]?.message || 'Dữ liệu không hợp lệ.' });
  }

  const env = getSupabaseEnv();
  const supabase = createSupabaseSsrClient(req, res);
  const adminClient = createSupabaseAdminClient();
  if (!supabase || !adminClient || !env.configured) {
    return res.status(503).json({ ok: false, error: 'Máy chủ chưa cấu hình đầy đủ biến môi trường Supabase.' });
  }

  const ip = getClientIp(req);
  const allowed = await checkRateLimit(adminClient, `delacc:${ip}`, 5, 15 * 60);
  if (!allowed) {
    return res.status(429).json({ ok: false, error: 'Thao tác quá nhiều lần. Vui lòng thử lại sau.' });
  }

  try {
    const { data: userData, error: userErr } = await supabase.auth.getUser();
    if (userErr || !userData?.user?.id) {
      return res.status(401).json({ ok: false, error: 'Phiên đăng nhập đã hết hạn.' });
    }

    const authUser = userData.user;
    if (authUser.email) {
      const checkPassRes = await fetch(`${env.url}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: { apikey: env.anonKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: authUser.email, password: parsed.data.password })
      });
      if (!checkPassRes.ok) {
        return res.status(403).json({ ok: false, error: 'Mật khẩu xác nhận không chính xác.' });
      }
    }

    // Xóa mềm (Soft-delete): đánh dấu deleted_at và lên lịch xóa hẳn sau 14 ngày để tránh mất nhầm dữ liệu
    const now = new Date();
    const scheduled = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);

    const { error: softErr } = await adminClient
      .from('profiles')
      .update({
        deleted_at: now.toISOString(),
        deletion_scheduled_at: scheduled.toISOString(),
        hide_on_leaderboard: true
      })
      .eq('id', authUser.id);

    if (softErr) {
      return res.status(500).json({ ok: false, error: 'Không thể xử lý yêu cầu xóa tài khoản lúc này.' });
    }

    await supabase.auth.signOut({ scope: 'global' });
    clearAllSupabaseCookies(req, res);

    return res.status(200).json({
      ok: true,
      scheduledFor: scheduled.toISOString(),
      message: 'Tài khoản đã được ẩn và đưa vào hàng chờ xóa vĩnh viễn sau 14 ngày.'
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Lỗi hệ thống khi xử lý yêu cầu xóa tài khoản.' });
  }
}
