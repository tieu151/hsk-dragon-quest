-- =============================================================================
-- KIỂM THỬ BẢO MẬT RLS & PHÂN QUYỀN CỘT (GIAI ĐOẠN 1.3)
-- Chạy trực tiếp trong Supabase SQL Editor hoặc psql.
-- Toàn bộ dữ liệu test nằm trong giao dịch BEGIN ... ROLLBACK (không làm bẩn DB thật!).
-- =============================================================================

BEGIN;

DO $$
DECLARE
  v_user_a UUID := '00000000-0000-4000-a000-000000000001';
  v_user_b UUID := '00000000-0000-4000-a000-000000000002';
  v_banned UUID := '00000000-0000-4000-a000-000000000003';
  v_admin  UUID := '00000000-0000-4000-a000-000000000099';
  v_cnt INT;
  v_err_caught BOOLEAN;
BEGIN
  -- 0. Tạo 4 user mẫu trong auth.users (trigger sẽ tự tạo profiles & user_progress)
  INSERT INTO auth.users (id, email, raw_user_meta_data, aud, role)
  VALUES
    (v_user_a, 'user_a_rls_test@example.com', '{"display_name":"User A"}', 'authenticated', 'authenticated'),
    (v_user_b, 'user_b_rls_test@example.com', '{"display_name":"User B"}', 'authenticated', 'authenticated'),
    (v_banned, 'banned_rls_test@example.com', '{"display_name":"Banned User"}', 'authenticated', 'authenticated'),
    (v_admin,  'admin_rls_test@example.com',  '{"display_name":"Admin Owner"}', 'authenticated', 'authenticated');

  -- Đánh dấu khóa v_banned & gán admin cho v_admin (chạy dưới quyền superuser hiện tại)
  UPDATE public.profiles SET is_banned = TRUE, banned_reason = 'Spam test' WHERE id = v_banned;
  INSERT INTO public.admin_users (user_id, granted_note) VALUES (v_admin, 'RLS test admin');

  -- ===========================================================================
  -- TEST 1: Người chưa đăng nhập (role = anon) KHÔNG đọc được dữ liệu người dùng
  -- ===========================================================================
  PERFORM set_config('role', 'anon', true);
  PERFORM set_config('request.jwt.claims', '{}', true);

  v_err_caught := FALSE;
  BEGIN
    SELECT COUNT(*) INTO v_cnt FROM public.profiles;
  EXCEPTION WHEN insufficient_privilege THEN
    v_err_caught := TRUE;
  END;
  ASSERT v_err_caught OR v_cnt = 0, 'FAIL Test 1a: anon đọc được profiles!';

  v_err_caught := FALSE;
  BEGIN
    SELECT COUNT(*) INTO v_cnt FROM public.user_progress;
  EXCEPTION WHEN insufficient_privilege THEN
    v_err_caught := TRUE;
  END;
  ASSERT v_err_caught OR v_cnt = 0, 'FAIL Test 1b: anon đọc được user_progress!';

  -- ===========================================================================
  -- TEST 2: User A KHÔNG đọc/sửa được dữ liệu của User B
  -- ===========================================================================
  PERFORM set_config('role', 'authenticated', true);
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('sub', v_user_a::text, 'role', 'authenticated', 'aal', 'aal1')::text,
    true
  );

  SELECT COUNT(*) INTO v_cnt FROM public.profiles WHERE id = v_user_b;
  ASSERT v_cnt = 0, 'FAIL Test 2a: User A đọc được profile của User B!';

  SELECT COUNT(*) INTO v_cnt FROM public.profiles WHERE id = v_user_a;
  ASSERT v_cnt = 1, 'FAIL Test 2b: User A không đọc được profile của chính mình!';

  UPDATE public.profiles SET display_name = 'Hacked By A' WHERE id = v_user_b;
  GET DIAGNOSTICS v_cnt = ROW_COUNT;
  ASSERT v_cnt = 0, 'FAIL Test 2c: User A sửa được profile của User B!';

  v_err_caught := FALSE;
  BEGIN
    INSERT INTO public.vocab_progress (user_id, word_id, status)
    VALUES (v_user_b, '你好', 'mastered');
  EXCEPTION WHEN OTHERS THEN
    v_err_caught := TRUE;
  END;
  ASSERT v_err_caught, 'FAIL Test 2d: User A chèn được vocab_progress cho User B!';

  -- ===========================================================================
  -- TEST 3: User thường KHÔNG tự nâng thành Admin, KHÔNG sửa được is_banned / xp
  -- ===========================================================================
  v_err_caught := FALSE;
  BEGIN
    INSERT INTO public.admin_users (user_id) VALUES (v_user_a);
  EXCEPTION WHEN OTHERS THEN
    v_err_caught := TRUE;
  END;
  ASSERT v_err_caught, 'FAIL Test 3a: User thường tự thêm mình vào admin_users!';

  v_err_caught := FALSE;
  BEGIN
    UPDATE public.profiles SET is_banned = FALSE, email = 'spoof@example.com' WHERE id = v_user_a;
  EXCEPTION WHEN OTHERS THEN
    v_err_caught := TRUE;
  END;
  ASSERT v_err_caught, 'FAIL Test 3b: User thường sửa được cột nhạy cảm is_banned/email!';

  v_err_caught := FALSE;
  BEGIN
    UPDATE public.user_progress SET xp = 999999 WHERE user_id = v_user_a;
  EXCEPTION WHEN OTHERS THEN
    v_err_caught := TRUE;
  END;
  ASSERT v_err_caught, 'FAIL Test 3c: User thường UPDATE trực tiếp được cột điểm XP!';

  -- ===========================================================================
  -- TEST 4: User bị khóa (is_banned = TRUE) KHÔNG ghi được dữ liệu (kể cả qua RPC)
  -- ===========================================================================
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('sub', v_banned::text, 'role', 'authenticated', 'aal', 'aal1')::text,
    true
  );

  v_err_caught := FALSE;
  BEGIN
    INSERT INTO public.vocab_progress (user_id, word_id, status)
    VALUES (v_banned, '你好', 'learning');
  EXCEPTION WHEN OTHERS THEN
    v_err_caught := TRUE;
  END;
  ASSERT v_err_caught, 'FAIL Test 4a: User bị is_banned vẫn INSERT được vocab_progress!';

  v_err_caught := FALSE;
  BEGIN
    PERFORM public.rpc_record_study_reward(50, 10, 5, 1, 1);
  EXCEPTION WHEN OTHERS THEN
    v_err_caught := TRUE;
  END;
  ASSERT v_err_caught, 'FAIL Test 4b: User bị is_banned vẫn gọi được rpc_record_study_reward!';

  -- ===========================================================================
  -- TEST 5: Admin CHƯA qua 2FA (aal1) bị chặn; Admin ĐÃ qua 2FA (aal2) được phép
  -- nhưng vẫn KHÔNG sửa/xóa được admin_audit_log
  -- ===========================================================================
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('sub', v_admin::text, 'role', 'authenticated', 'aal', 'aal1')::text,
    true
  );

  SELECT COUNT(*) INTO v_cnt FROM public.profiles WHERE id = v_user_a;
  ASSERT v_cnt = 0, 'FAIL Test 5a: Admin chưa qua 2FA (aal1) vẫn đọc được profile người khác!';

  -- Nâng phiên Admin lên aal2 (đã xác thực TOTP 2FA)
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('sub', v_admin::text, 'role', 'authenticated', 'aal', 'aal2')::text,
    true
  );

  SELECT COUNT(*) INTO v_cnt FROM public.profiles WHERE id = v_user_a;
  ASSERT v_cnt = 1, 'FAIL Test 5b: Admin đã qua 2FA (aal2) không đọc được danh sách user!';

  INSERT INTO public.admin_audit_log (admin_id, action, target_user_id, metadata)
  VALUES (v_admin, 'ban_user', v_user_b, '{"reason":"test"}'::jsonb);

  v_err_caught := FALSE;
  BEGIN
    DELETE FROM public.admin_audit_log WHERE admin_id = v_admin;
  EXCEPTION WHEN OTHERS THEN
    v_err_caught := TRUE;
  END;
  ASSERT v_err_caught, 'FAIL Test 5c: Xóa được dòng trong admin_audit_log!';

  PERFORM set_config('role', 'postgres', true);
  RAISE NOTICE '✅ ALL 5 RLS & PRIVILEGE SECURITY TESTS PASSED!';
END;
$$;

ROLLBACK;
