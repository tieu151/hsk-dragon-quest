// =============================================================================
// Công cụ Khởi tạo Tài khoản Người dùng An toàn (Idempotent CLI Script)
//
// TUÂN THỦ BẢO MẬT:
// - KHÔNG chứa bất kỳ mật khẩu hay khóa bí mật nào trong mã nguồn.
// - Đọc thông tin từ biến môi trường hoặc file .env cục bộ (đã nằm trong .gitignore).
//
// Cách chạy (Windows PowerShell):
//   $env:SEED_USERNAME="chotieu"
//   $env:SEED_EMAIL="tieule2k5+chotieu@gmail.com"
//   $env:SEED_PASSWORD="<mat_khau_cua_ban>"
//   node scripts/provision-user.mjs
// =============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { emailSchema, usernameSchema, strongPasswordSchema } from '../lib/schemas.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function loadLocalEnvIfPresent() {
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (!process.env[k]) process.env[k] = v;
    }
  }
}

export async function provisionSeedUser({
  supabaseUrl,
  serviceRoleKey,
  username,
  email,
  password,
  displayName = ''
}) {
  const cleanUrl = String(supabaseUrl || '').trim().replace(/\/+$/, '');
  const cleanKey = String(serviceRoleKey || '').trim();
  if (!cleanUrl || !cleanKey) {
    throw new Error('Thiếu SUPABASE_URL hoặc SUPABASE_SERVICE_ROLE_KEY trong biến môi trường.');
  }

  const uRes = usernameSchema.safeParse(username);
  if (!uRes.success) {
    throw new Error(`SEED_USERNAME không hợp lệ: ${uRes.error.issues[0]?.message}`);
  }
  const eRes = emailSchema.safeParse(email);
  if (!eRes.success) {
    throw new Error(`SEED_EMAIL không hợp lệ: ${eRes.error.issues[0]?.message}`);
  }
  const pRes = strongPasswordSchema.safeParse(password);
  if (!pRes.success) {
    throw new Error(`SEED_PASSWORD không hợp lệ: ${pRes.error.issues[0]?.message}`);
  }

  const validUsername = uRes.data;
  const validEmail = eRes.data;
  const validDisplayName = (displayName || validUsername).trim().slice(0, 60);

  const admin = createClient(cleanUrl, cleanKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  // Kiểm tra xem tài khoản đã tồn tại theo username hoặc email chưa
  const { data: existingProfile } = await admin
    .from('profiles')
    .select('id, email, username')
    .or(`username.eq.${validUsername},email.eq.${validEmail}`)
    .maybeSingle();

  let userId = existingProfile?.id || null;

  if (userId) {
    const { error: updErr } = await admin.auth.admin.updateUserById(userId, {
      email: validEmail,
      password: pRes.data,
      email_confirm: true,
      user_metadata: {
        username: validUsername,
        display_name: validDisplayName,
        avatar_url: '🐉'
      }
    });
    if (updErr) throw new Error(`Không thể cập nhật user đã có: ${updErr.message}`);
  } else {
    const { data: created, error: createErr } = await admin.auth.admin.createUser({
      email: validEmail,
      password: pRes.data,
      email_confirm: true,
      user_metadata: {
        username: validUsername,
        display_name: validDisplayName,
        avatar_url: '🐉'
      }
    });
    if (createErr) throw new Error(`Không thể tạo user mới: ${createErr.message}`);
    userId = created.user.id;
  }

  // Đảm bảo hồ sơ profiles đồng bộ username & trạng thái hoạt động
  const { error: profErr } = await admin
    .from('profiles')
    .upsert(
      {
        id: userId,
        email: validEmail,
        username: validUsername,
        display_name: validDisplayName,
        avatar_url: '🐉',
        is_banned: false,
        deleted_at: null
      },
      { onConflict: 'id' }
    );
  if (profErr) throw new Error(`Lỗi cập nhật bảng profiles: ${profErr.message}`);

  return { ok: true, userId, username: validUsername, email: validEmail };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadLocalEnvIfPresent();
  const username = process.env.SEED_USERNAME || 'chotieu';
  const email = process.env.SEED_EMAIL || 'tieule2k5+chotieu@gmail.com';
  const password = process.env.SEED_PASSWORD || '';

  if (!password) {
    console.error(
      '❌ Thiếu biến môi trường SEED_PASSWORD. Hãy truyền mật khẩu qua biến môi trường (không ghi vào code).'
    );
    process.exit(1);
  }

  provisionSeedUser({
    supabaseUrl: process.env.SUPABASE_URL,
    serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
    username,
    email,
    password,
    displayName: process.env.SEED_DISPLAY_NAME || 'Chợ Tiêu'
  })
    .then((r) => {
      console.log(`✅ Đã khởi tạo/cập nhật tài khoản @${r.username} (${r.email}) thành công! [UID: ${r.userId}]`);
    })
    .catch((err) => {
      console.error(`❌ Khởi tạo thất bại: ${err.message}`);
      process.exit(1);
    });
}
