-- =============================================================================
-- HSK Dragon Quest / Panda HSK — GIAI ĐOẠN 1: HẠ TẦNG DỮ LIỆU, ADMIN & RLS
-- File này hoàn toàn IDEMPOTENT (chạy lại nhiều lần an toàn không lỗi).
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- -----------------------------------------------------------------------------
-- 1. CẬP NHẬT BẢNG PROFILES & USER_PROGRESS
-- -----------------------------------------------------------------------------
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS username TEXT,
  ADD COLUMN IF NOT EXISTS is_banned BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS banned_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS banned_reason TEXT,
  ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deletion_scheduled_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'profiles_username_format_chk'
      AND conrelid = 'public.profiles'::regclass
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_username_format_chk
      CHECK (username IS NULL OR username ~ '^[a-z0-9_]{3,24}$');
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_username_unique
  ON public.profiles (lower(username))
  WHERE username IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_profiles_email_lower
  ON public.profiles (lower(email));

CREATE INDEX IF NOT EXISTS idx_profiles_banned_created
  ON public.profiles (is_banned, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_profiles_last_seen
  ON public.profiles (last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_profiles_deleted_at
  ON public.profiles (deleted_at)
  WHERE deleted_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_user_progress_xp_desc
  ON public.user_progress (xp DESC, level DESC);

-- -----------------------------------------------------------------------------
-- 2. BẢNG PHÂN QUYỀN ADMIN (Cách a: bảng riêng admin_users, KHÔNG tin user_metadata)
-- Chỉ chạy SQL tay (postgres) hoặc service_role mới ghi được.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_users (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  granted_note TEXT NOT NULL DEFAULT 'Manual SQL grant',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- -----------------------------------------------------------------------------
-- 3. BẢNG NHẬT KÝ HOẠT ĐỘNG ADMIN (APPEND-ONLY: Chỉ INSERT, cấm UPDATE/DELETE)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  action TEXT NOT NULL CHECK (char_length(trim(action)) BETWEEN 1 AND 120),
  target_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created_at
  ON public.admin_audit_log (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_admin_audit_log_admin_id
  ON public.admin_audit_log (admin_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_admin_audit_log_target_user
  ON public.admin_audit_log (target_user_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.prevent_audit_log_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'admin_audit_log is immutable: % is forbidden', TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS trg_admin_audit_log_immutable ON public.admin_audit_log;
CREATE TRIGGER trg_admin_audit_log_immutable
  BEFORE UPDATE OR DELETE ON public.admin_audit_log
  FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();

-- -----------------------------------------------------------------------------
-- 4. BẢNG GIỚI HẠN TẦN SUẤT BỀN VỮNG (CHỐNG SPAM TRÊN SERVERLESS)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.auth_rate_limits (
  bucket_key TEXT PRIMARY KEY CHECK (char_length(bucket_key) BETWEEN 1 AND 200),
  hit_count INT NOT NULL DEFAULT 1 CHECK (hit_count >= 0),
  reset_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_reset_at
  ON public.auth_rate_limits (reset_at);

-- -----------------------------------------------------------------------------
-- 5. CÁC HÀM KIỂM TRA QUYỀN & TRẠNG THÁI (SECURITY DEFINER, search_path CỐ ĐỊNH)
-- -----------------------------------------------------------------------------

-- Kiểm tra người dùng hiện tại đã đăng nhập, chưa bị khóa (is_banned = false) và chưa xóa mềm
CREATE OR REPLACE FUNCTION public.is_active_user()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE
    WHEN auth.uid() IS NULL THEN FALSE
    ELSE EXISTS (
      SELECT 1
      FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.is_banned = FALSE
        AND p.deleted_at IS NULL
    )
  END;
$$;

-- Kiểm tra có nằm trong bảng admin_users hay không (dùng để kiểm tra bước 1 trước khi đòi MFA)
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE
    WHEN auth.uid() IS NULL THEN FALSE
    ELSE EXISTS (
      SELECT 1
      FROM public.admin_users au
      JOIN public.profiles p ON p.id = au.user_id
      WHERE au.user_id = auth.uid()
        AND p.is_banned = FALSE
        AND p.deleted_at IS NULL
    )
  END;
$$;

-- Kiểm tra quyền Admin KÈM xác thực 2 lớp (aal2) trong JWT (dùng cho mọi RLS policy của Admin)
CREATE OR REPLACE FUNCTION public.is_admin_mfa()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.is_admin()
     AND COALESCE(auth.jwt()->>'aal', '') = 'aal2';
$$;

GRANT EXECUTE ON FUNCTION public.is_active_user() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_admin_mfa() TO authenticated;

-- -----------------------------------------------------------------------------
-- 6. TRIGGER TỰ TẠO PROFILES + USER_PROGRESS KHI CÓ USER MỚI & BẢO VỆ CỘT NHẠY CẢM
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_name TEXT;
  v_avatar TEXT;
  v_raw_username TEXT;
  v_username TEXT := NULL;
BEGIN
  v_name := COALESCE(
    NULLIF(regexp_replace(trim(COALESCE(NEW.raw_user_meta_data->>'display_name', '')), '[<>"''`]', '', 'g'), ''),
    NULLIF(split_part(COALESCE(NEW.email, ''), '@', 1), ''),
    'Học viên HSK'
  );
  v_avatar := COALESCE(NULLIF(trim(COALESCE(NEW.raw_user_meta_data->>'avatar_url', '')), ''), '🐼');
  IF char_length(v_avatar) > 16 THEN
    v_avatar := '🐼';
  END IF;

  v_raw_username := lower(trim(COALESCE(NEW.raw_user_meta_data->>'username', '')));
  IF v_raw_username ~ '^[a-z0-9_]{3,24}$' THEN
    IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE lower(username) = v_raw_username) THEN
      v_username := v_raw_username;
    END IF;
  END IF;

  INSERT INTO public.profiles (id, email, username, display_name, avatar_url, last_seen_at)
  VALUES (NEW.id, lower(NEW.email), v_username, left(v_name, 60), v_avatar, now())
  ON CONFLICT (id) DO UPDATE SET
    email = COALESCE(EXCLUDED.email, public.profiles.email),
    username = COALESCE(public.profiles.username, EXCLUDED.username);

  INSERT INTO public.user_progress (user_id)
  VALUES (NEW.id)
  ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO public.notification_settings (user_id)
  VALUES (NEW.id)
  ON CONFLICT (user_id) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- Chặn tuyệt đối người dùng thường tự ý sửa cột nhạy cảm (ngay cả khi gọi thẳng PostgREST)
CREATE OR REPLACE FUNCTION public.protect_profile_sensitive_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_jwt_role TEXT := COALESCE(current_setting('request.jwt.claim.role', true), (auth.jwt()->>'role'), '');
  v_db_user TEXT := current_user;
BEGIN
  -- Cho phép postgres superuser, supabase_auth_admin hoặc service_role (server nội bộ)
  IF v_db_user IN ('postgres', 'supabase_admin', 'supabase_auth_admin')
     OR session_user IN ('postgres', 'supabase_admin')
     OR v_jwt_role = 'service_role' THEN
    RETURN NEW;
  END IF;

  -- Không ai qua API được phép đổi khóa chính id hoặc created_at
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Không được phép thay đổi định danh hoặc ngày tạo tài khoản.';
  END IF;

  -- Nếu là Admin đã xác thực 2FA (aal2), cho phép cập nhật trạng thái khóa / xóa mềm của user khác
  IF public.is_admin_mfa() THEN
    RETURN NEW;
  END IF;

  -- Người dùng thường: cấm tuyệt đối sửa email, username, is_banned, banned_at, banned_reason, deleted_at, deletion_scheduled_at
  IF NEW.email IS DISTINCT FROM OLD.email
     OR NEW.username IS DISTINCT FROM OLD.username
     OR NEW.is_banned IS DISTINCT FROM OLD.is_banned
     OR NEW.banned_at IS DISTINCT FROM OLD.banned_at
     OR NEW.banned_reason IS DISTINCT FROM OLD.banned_reason
     OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at
     OR NEW.deletion_scheduled_at IS DISTINCT FROM OLD.deletion_scheduled_at THEN
    RAISE EXCEPTION 'Bạn không có quyền thay đổi các trường bảo mật của tài khoản.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_profile_sensitive_cols ON public.profiles;
CREATE TRIGGER trg_protect_profile_sensitive_cols
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.protect_profile_sensitive_columns();

-- Cập nhật View Bảng xếp hạng: ẩn người bị khóa hoặc đã xóa mềm, không lộ email/id
DROP VIEW IF EXISTS public.leaderboard_scores;
CREATE VIEW public.leaderboard_scores AS
SELECT
  p.display_name,
  p.avatar_url,
  up.level,
  up.xp,
  up.current_streak
FROM public.profiles p
JOIN public.user_progress up ON up.user_id = p.id
WHERE p.hide_on_leaderboard = FALSE
  AND p.is_banned = FALSE
  AND p.deleted_at IS NULL
ORDER BY up.xp DESC, up.level DESC
LIMIT 50;

GRANT SELECT ON public.leaderboard_scores TO anon, authenticated;

-- -----------------------------------------------------------------------------
-- 7. BẬT ROW LEVEL SECURITY (RLS) CHO 100% BẢNG TRONG SCHEMA PUBLIC
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', r.tablename);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY;', r.tablename);
  END LOOP;
END;
$$;

-- -----------------------------------------------------------------------------
-- 8. PHÂN QUYỀN CỘT (COLUMN PRIVILEGES) & THU HỒI DELETE HÀNG LOẠT
-- -----------------------------------------------------------------------------

-- Bảng nhạy cảm nội bộ: khóa sạch với anon & authenticated
REVOKE ALL ON public.admin_users FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.auth_rate_limits FROM PUBLIC, anon, authenticated;

-- admin_audit_log: chỉ cho authenticated (sẽ bị lọc tiếp bởi RLS is_admin_mfa) SELECT & INSERT
REVOKE ALL ON public.admin_audit_log FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.admin_audit_log TO authenticated;

-- profiles: cấm anon đọc trực tiếp, cấm authenticated INSERT/DELETE, chỉ cho UPDATE các cột hiển thị an toàn
REVOKE ALL ON public.profiles FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.profiles TO authenticated;
GRANT UPDATE (
  display_name,
  avatar_url,
  current_hsk_level,
  daily_goal_minutes,
  timezone,
  hide_on_leaderboard,
  theme,
  last_seen_at,
  updated_at
) ON public.profiles TO authenticated;

-- user_progress: người dùng CHỈ ĐƯỢC ĐỌC (SELECT). Cấm INSERT/UPDATE/DELETE trực tiếp cột điểm/XP!
REVOKE ALL ON public.user_progress FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.user_progress TO authenticated;

-- Thu hồi DELETE hàng loạt trên các bảng lịch sử & tiến độ học tập
REVOKE ALL ON public.vocab_progress FROM PUBLIC, anon;
REVOKE DELETE, TRUNCATE ON public.vocab_progress FROM authenticated;
GRANT SELECT, INSERT, UPDATE ON public.vocab_progress TO authenticated;

REVOKE ALL ON public.custom_decks FROM PUBLIC, anon;
REVOKE TRUNCATE ON public.custom_decks FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.custom_decks TO authenticated;

REVOKE ALL ON public.exam_attempts FROM PUBLIC, anon;
REVOKE DELETE, TRUNCATE ON public.exam_attempts FROM authenticated;
GRANT SELECT, INSERT, UPDATE ON public.exam_attempts TO authenticated;

REVOKE ALL ON public.pronunciation_results FROM PUBLIC, anon;
REVOKE DELETE, TRUNCATE ON public.pronunciation_results FROM authenticated;
GRANT SELECT, INSERT ON public.pronunciation_results TO authenticated;

REVOKE ALL ON public.learning_content_progress FROM PUBLIC, anon;
REVOKE DELETE, TRUNCATE ON public.learning_content_progress FROM authenticated;
GRANT SELECT, INSERT, UPDATE ON public.learning_content_progress TO authenticated;

REVOKE ALL ON public.badges FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.badges FROM anon, authenticated;
GRANT SELECT ON public.badges TO anon, authenticated;

REVOKE ALL ON public.user_badges FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.user_badges TO authenticated;

REVOKE ALL ON public.daily_stats FROM PUBLIC, anon;
REVOKE DELETE, TRUNCATE ON public.daily_stats FROM authenticated;
GRANT SELECT, INSERT, UPDATE ON public.daily_stats TO authenticated;

REVOKE ALL ON public.content_reports FROM PUBLIC, anon;
REVOKE UPDATE, DELETE, TRUNCATE ON public.content_reports FROM authenticated;
GRANT SELECT, INSERT ON public.content_reports TO authenticated;

REVOKE ALL ON public.feedback FROM PUBLIC, anon;
REVOKE UPDATE, DELETE, TRUNCATE ON public.feedback FROM authenticated;
GRANT SELECT, INSERT ON public.feedback TO authenticated;

REVOKE ALL ON public.notification_settings FROM PUBLIC, anon;
REVOKE DELETE, TRUNCATE ON public.notification_settings FROM authenticated;
GRANT SELECT, INSERT, UPDATE ON public.notification_settings TO authenticated;

-- Cho phép service_role toàn quyền vận hành phía server (trừ trigger bất biến trên admin_audit_log)
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;

-- -----------------------------------------------------------------------------
-- 9. CHÍNH SÁCH RLS CHI TIẾT CHO TỪNG BẢNG (USER THƯỜNG vs ADMIN CÓ MFA aal2)
-- -----------------------------------------------------------------------------

-- 9.1 profiles
DROP POLICY IF EXISTS "profiles_select_own" ON public.profiles;
DROP POLICY IF EXISTS "profiles_update_own" ON public.profiles;
DROP POLICY IF EXISTS "profiles_admin_select_all" ON public.profiles;
DROP POLICY IF EXISTS "profiles_admin_update_all" ON public.profiles;

CREATE POLICY "profiles_select_own"
  ON public.profiles FOR SELECT
  TO authenticated
  USING (auth.uid() = id AND public.is_active_user());

CREATE POLICY "profiles_update_own"
  ON public.profiles FOR UPDATE
  TO authenticated
  USING (auth.uid() = id AND public.is_active_user())
  WITH CHECK (auth.uid() = id AND public.is_active_user());

CREATE POLICY "profiles_admin_select_all"
  ON public.profiles FOR SELECT
  TO authenticated
  USING (public.is_admin_mfa());

CREATE POLICY "profiles_admin_update_all"
  ON public.profiles FOR UPDATE
  TO authenticated
  USING (public.is_admin_mfa())
  WITH CHECK (public.is_admin_mfa());

-- 9.2 user_progress (User chỉ SELECT dòng của mình; Admin MFA xem được toàn bộ)
DROP POLICY IF EXISTS "user_progress_select_own" ON public.user_progress;
DROP POLICY IF EXISTS "user_progress_update_safe_cols" ON public.user_progress;
DROP POLICY IF EXISTS "user_progress_admin_select_all" ON public.user_progress;

CREATE POLICY "user_progress_select_own"
  ON public.user_progress FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id AND public.is_active_user());

CREATE POLICY "user_progress_admin_select_all"
  ON public.user_progress FOR SELECT
  TO authenticated
  USING (public.is_admin_mfa());

-- 9.3 admin_users (Không mở policy ghi nào cho client; chỉ Admin MFA tự đọc danh sách admin nếu cần)
DROP POLICY IF EXISTS "admin_users_select_mfa" ON public.admin_users;
GRANT SELECT ON public.admin_users TO authenticated;
CREATE POLICY "admin_users_select_mfa"
  ON public.admin_users FOR SELECT
  TO authenticated
  USING (public.is_admin_mfa());

-- 9.4 admin_audit_log (Chỉ Admin MFA được đọc và ghi dòng mang admin_id = chính mình)
DROP POLICY IF EXISTS "admin_audit_select_mfa" ON public.admin_audit_log;
DROP POLICY IF EXISTS "admin_audit_insert_mfa" ON public.admin_audit_log;

CREATE POLICY "admin_audit_select_mfa"
  ON public.admin_audit_log FOR SELECT
  TO authenticated
  USING (public.is_admin_mfa());

CREATE POLICY "admin_audit_insert_mfa"
  ON public.admin_audit_log FOR INSERT
  TO authenticated
  WITH CHECK (public.is_admin_mfa() AND admin_id = auth.uid());

-- 9.5 vocab_progress
DROP POLICY IF EXISTS "vocab_progress_all_own" ON public.vocab_progress;
DROP POLICY IF EXISTS "vocab_progress_select_own" ON public.vocab_progress;
DROP POLICY IF EXISTS "vocab_progress_insert_own" ON public.vocab_progress;
DROP POLICY IF EXISTS "vocab_progress_update_own" ON public.vocab_progress;
DROP POLICY IF EXISTS "vocab_progress_admin_select" ON public.vocab_progress;

CREATE POLICY "vocab_progress_select_own"
  ON public.vocab_progress FOR SELECT TO authenticated
  USING ((auth.uid() = user_id AND public.is_active_user()) OR public.is_admin_mfa());

CREATE POLICY "vocab_progress_insert_own"
  ON public.vocab_progress FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id AND public.is_active_user());

CREATE POLICY "vocab_progress_update_own"
  ON public.vocab_progress FOR UPDATE TO authenticated
  USING (auth.uid() = user_id AND public.is_active_user())
  WITH CHECK (auth.uid() = user_id AND public.is_active_user());

-- 9.6 custom_decks
DROP POLICY IF EXISTS "custom_decks_all_own" ON public.custom_decks;
DROP POLICY IF EXISTS "custom_decks_select_own" ON public.custom_decks;
DROP POLICY IF EXISTS "custom_decks_insert_own" ON public.custom_decks;
DROP POLICY IF EXISTS "custom_decks_update_own" ON public.custom_decks;
DROP POLICY IF EXISTS "custom_decks_delete_own" ON public.custom_decks;

CREATE POLICY "custom_decks_select_own"
  ON public.custom_decks FOR SELECT TO authenticated
  USING (auth.uid() = user_id AND public.is_active_user());

CREATE POLICY "custom_decks_insert_own"
  ON public.custom_decks FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id AND public.is_active_user());

CREATE POLICY "custom_decks_update_own"
  ON public.custom_decks FOR UPDATE TO authenticated
  USING (auth.uid() = user_id AND public.is_active_user())
  WITH CHECK (auth.uid() = user_id AND public.is_active_user());

CREATE POLICY "custom_decks_delete_own"
  ON public.custom_decks FOR DELETE TO authenticated
  USING (auth.uid() = user_id AND public.is_active_user());

-- 9.7 exam_attempts
DROP POLICY IF EXISTS "exam_attempts_all_own" ON public.exam_attempts;
DROP POLICY IF EXISTS "exam_attempts_select_own" ON public.exam_attempts;
DROP POLICY IF EXISTS "exam_attempts_insert_own" ON public.exam_attempts;
DROP POLICY IF EXISTS "exam_attempts_update_own" ON public.exam_attempts;

CREATE POLICY "exam_attempts_select_own"
  ON public.exam_attempts FOR SELECT TO authenticated
  USING ((auth.uid() = user_id AND public.is_active_user()) OR public.is_admin_mfa());

CREATE POLICY "exam_attempts_insert_own"
  ON public.exam_attempts FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id AND public.is_active_user());

CREATE POLICY "exam_attempts_update_own"
  ON public.exam_attempts FOR UPDATE TO authenticated
  USING (auth.uid() = user_id AND public.is_active_user())
  WITH CHECK (auth.uid() = user_id AND public.is_active_user());

-- 9.8 pronunciation_results
DROP POLICY IF EXISTS "pronunciation_all_own" ON public.pronunciation_results;
DROP POLICY IF EXISTS "pronunciation_select_own" ON public.pronunciation_results;
DROP POLICY IF EXISTS "pronunciation_insert_own" ON public.pronunciation_results;

CREATE POLICY "pronunciation_select_own"
  ON public.pronunciation_results FOR SELECT TO authenticated
  USING (auth.uid() = user_id AND public.is_active_user());

CREATE POLICY "pronunciation_insert_own"
  ON public.pronunciation_results FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id AND public.is_active_user());

-- 9.9 learning_content_progress
DROP POLICY IF EXISTS "learning_content_all_own" ON public.learning_content_progress;
DROP POLICY IF EXISTS "learning_content_select_own" ON public.learning_content_progress;
DROP POLICY IF EXISTS "learning_content_insert_own" ON public.learning_content_progress;
DROP POLICY IF EXISTS "learning_content_update_own" ON public.learning_content_progress;

CREATE POLICY "learning_content_select_own"
  ON public.learning_content_progress FOR SELECT TO authenticated
  USING (auth.uid() = user_id AND public.is_active_user());

CREATE POLICY "learning_content_insert_own"
  ON public.learning_content_progress FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id AND public.is_active_user());

CREATE POLICY "learning_content_update_own"
  ON public.learning_content_progress FOR UPDATE TO authenticated
  USING (auth.uid() = user_id AND public.is_active_user())
  WITH CHECK (auth.uid() = user_id AND public.is_active_user());

-- 9.10 badges & user_badges
DROP POLICY IF EXISTS "badges_public_read" ON public.badges;
CREATE POLICY "badges_public_read"
  ON public.badges FOR SELECT TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "user_badges_select_own" ON public.user_badges;
CREATE POLICY "user_badges_select_own"
  ON public.user_badges FOR SELECT TO authenticated
  USING (auth.uid() = user_id AND public.is_active_user());

-- 9.11 daily_stats
DROP POLICY IF EXISTS "daily_stats_all_own" ON public.daily_stats;
DROP POLICY IF EXISTS "daily_stats_select_own" ON public.daily_stats;
DROP POLICY IF EXISTS "daily_stats_insert_own" ON public.daily_stats;
DROP POLICY IF EXISTS "daily_stats_update_own" ON public.daily_stats;

CREATE POLICY "daily_stats_select_own"
  ON public.daily_stats FOR SELECT TO authenticated
  USING (auth.uid() = user_id AND public.is_active_user());

CREATE POLICY "daily_stats_insert_own"
  ON public.daily_stats FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id AND public.is_active_user());

CREATE POLICY "daily_stats_update_own"
  ON public.daily_stats FOR UPDATE TO authenticated
  USING (auth.uid() = user_id AND public.is_active_user())
  WITH CHECK (auth.uid() = user_id AND public.is_active_user());

-- 9.12 content_reports & feedback & notification_settings
DROP POLICY IF EXISTS "content_reports_own" ON public.content_reports;
DROP POLICY IF EXISTS "content_reports_select_own" ON public.content_reports;
DROP POLICY IF EXISTS "content_reports_insert_own" ON public.content_reports;

CREATE POLICY "content_reports_select_own"
  ON public.content_reports FOR SELECT TO authenticated
  USING ((auth.uid() = user_id AND public.is_active_user()) OR public.is_admin_mfa());

CREATE POLICY "content_reports_insert_own"
  ON public.content_reports FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id AND public.is_active_user());

DROP POLICY IF EXISTS "feedback_insert_any" ON public.feedback;
DROP POLICY IF EXISTS "feedback_select_own" ON public.feedback;

CREATE POLICY "feedback_select_own"
  ON public.feedback FOR SELECT TO authenticated
  USING ((auth.uid() = user_id AND public.is_active_user()) OR public.is_admin_mfa());

CREATE POLICY "feedback_insert_own"
  ON public.feedback FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id AND public.is_active_user());

DROP POLICY IF EXISTS "notification_settings_all_own" ON public.notification_settings;
DROP POLICY IF EXISTS "notification_settings_select_own" ON public.notification_settings;
DROP POLICY IF EXISTS "notification_settings_insert_own" ON public.notification_settings;
DROP POLICY IF EXISTS "notification_settings_update_own" ON public.notification_settings;

CREATE POLICY "notification_settings_select_own"
  ON public.notification_settings FOR SELECT TO authenticated
  USING (auth.uid() = user_id AND public.is_active_user());

CREATE POLICY "notification_settings_insert_own"
  ON public.notification_settings FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id AND public.is_active_user());

CREATE POLICY "notification_settings_update_own"
  ON public.notification_settings FOR UPDATE TO authenticated
  USING (auth.uid() = user_id AND public.is_active_user())
  WITH CHECK (auth.uid() = user_id AND public.is_active_user());

-- -----------------------------------------------------------------------------
-- 10. CÁC HÀM SERVER / RPC AN TOÀN (KIỂM TRA is_active_user & CHỐNG GHI ĐÈ TIẾN ĐỘ)
-- -----------------------------------------------------------------------------

-- Hàm rate-limit nguyên tử chạy phía server (chỉ service_role được gọi)
CREATE OR REPLACE FUNCTION public.rpc_check_rate_limit(
  p_bucket_key TEXT,
  p_max_hits INT,
  p_window_seconds INT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_row public.auth_rate_limits;
  v_allowed BOOLEAN;
BEGIN
  -- Dọn ngẫu nhiên các bucket đã hết hạn để bảng luôn gọn nhẹ
  DELETE FROM public.auth_rate_limits
  WHERE reset_at < (v_now - INTERVAL '1 hour')
    AND ctid IN (
      SELECT ctid FROM public.auth_rate_limits
      WHERE reset_at < (v_now - INTERVAL '1 hour')
      LIMIT 50
    );

  INSERT INTO public.auth_rate_limits (bucket_key, hit_count, reset_at, updated_at)
  VALUES (
    left(p_bucket_key, 200),
    1,
    v_now + make_interval(secs => GREATEST(1, p_window_seconds)),
    v_now
  )
  ON CONFLICT (bucket_key) DO UPDATE SET
    hit_count = CASE
      WHEN public.auth_rate_limits.reset_at <= v_now THEN 1
      ELSE public.auth_rate_limits.hit_count + 1
    END,
    reset_at = CASE
      WHEN public.auth_rate_limits.reset_at <= v_now
        THEN v_now + make_interval(secs => GREATEST(1, p_window_seconds))
      ELSE public.auth_rate_limits.reset_at
    END,
    updated_at = v_now
  RETURNING * INTO v_row;

  v_allowed := v_row.hit_count <= p_max_hits;
  RETURN jsonb_build_object(
    'allowed', v_allowed,
    'remaining', GREATEST(0, p_max_hits - v_row.hit_count),
    'reset_at', v_row.reset_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_check_rate_limit(TEXT, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_check_rate_limit(TEXT, INT, INT) TO service_role;

-- Hàm nội bộ tra email từ username khi đăng nhập (chỉ service_role được gọi, không lộ ra client)
CREATE OR REPLACE FUNCTION public.rpc_resolve_login_email(p_identifier TEXT)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT p.email
  FROM public.profiles p
  WHERE lower(p.username) = lower(trim(p_identifier))
    AND p.deleted_at IS NULL
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.rpc_resolve_login_email(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_resolve_login_email(TEXT) TO service_role;

-- Cập nhật rpc_record_study_reward: bắt buộc is_active_user() (chặn user bị khóa ghi điểm)
CREATE OR REPLACE FUNCTION public.rpc_record_study_reward(
  p_xp_delta INT DEFAULT 0,
  p_coins_delta INT DEFAULT 0,
  p_study_minutes INT DEFAULT 0,
  p_words_learned INT DEFAULT 0,
  p_words_reviewed INT DEFAULT 0
)
RETURNS public.user_progress
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_today DATE := (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_xp INT := GREATEST(0, LEAST(COALESCE(p_xp_delta, 0), 150));
  v_coins INT := GREATEST(0, LEAST(COALESCE(p_coins_delta, 0), 60));
  v_mins INT := GREATEST(0, LEAST(COALESCE(p_study_minutes, 0), 180));
  v_learned INT := GREATEST(0, LEAST(COALESCE(p_words_learned, 0), 200));
  v_reviewed INT := GREATEST(0, LEAST(COALESCE(p_words_reviewed, 0), 500));
  v_row public.user_progress;
  v_new_streak INT;
BEGIN
  IF v_uid IS NULL OR NOT public.is_active_user() THEN
    RAISE EXCEPTION 'Tài khoản chưa đăng nhập hoặc đã bị khóa.';
  END IF;

  SELECT * INTO v_row FROM public.user_progress WHERE user_id = v_uid FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.user_progress (user_id) VALUES (v_uid) RETURNING * INTO v_row;
  END IF;

  IF v_row.last_study_date = v_today THEN
    v_new_streak := GREATEST(1, v_row.current_streak);
  ELSIF v_row.last_study_date = (v_today - 1) THEN
    v_new_streak := v_row.current_streak + 1;
  ELSE
    v_new_streak := 1;
  END IF;

  UPDATE public.user_progress
  SET
    xp = v_row.xp + v_xp,
    coins = v_row.coins + v_coins,
    level = FLOOR((v_row.xp + v_xp) / 100)::INT + 1,
    current_streak = v_new_streak,
    longest_streak = GREATEST(v_row.longest_streak, v_new_streak),
    last_study_date = v_today
  WHERE user_id = v_uid
  RETURNING * INTO v_row;

  INSERT INTO public.daily_stats (user_id, stat_date, study_minutes, words_learned, words_reviewed)
  VALUES (v_uid, v_today, v_mins, v_learned, v_reviewed)
  ON CONFLICT (user_id, stat_date) DO UPDATE SET
    study_minutes = public.daily_stats.study_minutes + EXCLUDED.study_minutes,
    words_learned = public.daily_stats.words_learned + EXCLUDED.words_learned,
    words_reviewed = public.daily_stats.words_reviewed + EXCLUDED.words_reviewed;

  PERFORM public.internal_evaluate_badges(v_uid);
  RETURN v_row;
END;
$$;

-- Cập nhật rpc_submit_exam_attempt: bắt buộc is_active_user()
CREATE OR REPLACE FUNCTION public.rpc_submit_exam_attempt(
  p_hsk_level INT,
  p_exam_code TEXT,
  p_exam_type TEXT,
  p_skill_scores JSONB,
  p_total_score NUMERIC,
  p_max_score NUMERIC,
  p_passed BOOLEAN,
  p_duration_seconds INT,
  p_answers JSONB
)
RETURNS public.exam_attempts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_attempt public.exam_attempts;
  v_bonus_xp INT;
  v_bonus_coins INT;
BEGIN
  IF v_uid IS NULL OR NOT public.is_active_user() THEN
    RAISE EXCEPTION 'Tài khoản chưa đăng nhập hoặc đã bị khóa.';
  END IF;
  IF p_max_score <= 0 OR p_total_score < 0 OR p_total_score > p_max_score THEN
    RAISE EXCEPTION 'Invalid exam score bounds';
  END IF;

  INSERT INTO public.exam_attempts (
    user_id, hsk_level, exam_code, exam_type, skill_scores,
    total_score, max_score, passed, duration_seconds, draft_state, answers, status, submitted_at
  )
  VALUES (
    v_uid, p_hsk_level, p_exam_code, COALESCE(p_exam_type, 'mock'), COALESCE(p_skill_scores, '{}'::jsonb),
    p_total_score, p_max_score, COALESCE(p_passed, FALSE), GREATEST(0, COALESCE(p_duration_seconds, 0)),
    NULL, COALESCE(p_answers, '{}'::jsonb), 'submitted', now()
  )
  ON CONFLICT (user_id, exam_code) DO UPDATE SET
    skill_scores = EXCLUDED.skill_scores,
    total_score = EXCLUDED.total_score,
    max_score = EXCLUDED.max_score,
    passed = EXCLUDED.passed,
    duration_seconds = EXCLUDED.duration_seconds,
    draft_state = NULL,
    answers = EXCLUDED.answers,
    status = 'submitted',
    submitted_at = now()
  RETURNING * INTO v_attempt;

  v_bonus_xp := CASE WHEN p_passed THEN 120 ELSE 40 END;
  v_bonus_coins := CASE WHEN p_passed THEN 25 ELSE 8 END;
  PERFORM public.rpc_record_study_reward(v_bonus_xp, v_bonus_coins, GREATEST(1, COALESCE(p_duration_seconds, 60) / 60), 0, 0);

  RETURN v_attempt;
END;
$$;

-- Cập nhật rpc_migrate_local_data (Mục 1.5): CHỈ CHẠY 1 LẦN, KHÔNG GHI ĐÈ NẾU ĐÃ CÓ TIẾN ĐỘ!
CREATE OR REPLACE FUNCTION public.rpc_migrate_local_data(p_payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_prof public.profiles;
  v_prog public.user_progress;
  v_existing_words INT := 0;
  v_profile JSONB := COALESCE(p_payload->'profile', '{}'::jsonb);
  v_srs JSONB := COALESCE(p_payload->'srs', '{}'::jsonb);
  v_decks JSONB := COALESCE(p_payload->'customDecks', '[]'::jsonb);
  v_k TEXT;
  v_v JSONB;
  v_item JSONB;
  v_streak INT;
  v_status TEXT;
  v_migrated_words INT := 0;
  v_safe_xp BIGINT;
  v_safe_coins BIGINT;
BEGIN
  IF v_uid IS NULL OR NOT public.is_active_user() THEN
    RAISE EXCEPTION 'Tài khoản chưa đăng nhập hoặc đã bị khóa.';
  END IF;

  SELECT * INTO v_prof FROM public.profiles WHERE id = v_uid FOR UPDATE;
  SELECT * INTO v_prog FROM public.user_progress WHERE user_id = v_uid FOR UPDATE;
  SELECT COUNT(*) INTO v_existing_words FROM public.vocab_progress WHERE user_id = v_uid;

  -- Tuyệt đối không ghi đè nếu tài khoản đã từng nhập hoặc đã có sẵn tiến độ học
  IF v_prof.migrated_from_local = TRUE
     OR COALESCE(v_prog.xp, 0) > 0
     OR v_existing_words > 0 THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'skipped', TRUE,
      'reason', 'Tài khoản đã có sẵn tiến độ trên đám mây, hệ thống giữ nguyên để không ghi đè.'
    );
  END IF;

  -- Giới hạn trần hợp lý khi nhập từ localStorage để chống bơm điểm giả
  v_safe_xp := LEAST(3000, GREATEST(0, COALESCE((v_profile->>'xp')::BIGINT, 0)));
  v_safe_coins := LEAST(1000, GREATEST(0, COALESCE((v_profile->>'coins')::BIGINT, 0)));

  UPDATE public.profiles
  SET
    current_hsk_level = LEAST(9, GREATEST(1, COALESCE((v_profile->>'activeWorld')::INT, current_hsk_level))),
    migrated_from_local = TRUE
  WHERE id = v_uid;

  UPDATE public.user_progress
  SET
    xp = v_safe_xp,
    coins = v_safe_coins,
    current_streak = LEAST(365, GREATEST(0, COALESCE((v_profile->>'streak')::INT, 0))),
    longest_streak = LEAST(365, GREATEST(0, COALESCE((v_profile->>'streak')::INT, 0))),
    level = FLOOR(v_safe_xp / 100)::INT + 1
  WHERE user_id = v_uid;

  FOR v_k, v_v IN SELECT * FROM jsonb_each(v_srs)
  LOOP
    EXIT WHEN v_migrated_words >= 2000;
    IF char_length(trim(v_k)) BETWEEN 1 AND 32 THEN
      v_streak := LEAST(20, GREATEST(0, COALESCE((v_v->>'streak')::INT, 0)));
      v_status := CASE WHEN v_streak >= 3 THEN 'mastered' ELSE 'learning' END;

      INSERT INTO public.vocab_progress (
        user_id, word_id, status, correct_count, srs_streak, srs_interval_days, last_reviewed_at
      )
      VALUES (
        v_uid, trim(v_k), v_status, v_streak, v_streak,
        CASE WHEN v_streak >= 3 THEN 7 ELSE 1 END,
        now()
      )
      ON CONFLICT (user_id, word_id) DO NOTHING;

      v_migrated_words := v_migrated_words + 1;
    END IF;
  END LOOP;

  IF jsonb_typeof(v_decks) = 'array' THEN
    FOR v_item IN SELECT * FROM jsonb_array_elements(v_decks) LIMIT 20
    LOOP
      INSERT INTO public.custom_decks (user_id, client_deck_id, title, words)
      VALUES (
        v_uid,
        left(COALESCE(v_item->>'id', md5(v_item::text)), 64),
        left(regexp_replace(COALESCE(NULLIF(trim(v_item->>'title'), ''), 'Bộ thẻ cũ'), '[<>"''`]', '', 'g'), 120),
        COALESCE(v_item->'words', '[]'::jsonb)
      )
      ON CONFLICT (user_id, client_deck_id) DO NOTHING;
    END LOOP;
  END IF;

  PERFORM public.internal_evaluate_badges(v_uid);

  RETURN jsonb_build_object(
    'ok', TRUE,
    'migrated_words', v_migrated_words
  );
END;
$$;
