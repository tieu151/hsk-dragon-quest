-- =============================================================================
-- CÂU LỆNH GÁN QUYỀN ADMIN CHẠY TAY (CHỈ CHẠY TRONG SUPABASE SQL EDITOR)
-- Yêu cầu: Tài khoản tieule2k5@gmail.com đã đăng ký và xác minh email trước.
-- Hoàn toàn KHÔNG có API hay nút giao diện nào cho phép tự nâng quyền này.
-- =============================================================================

DO $$
DECLARE
  v_admin_uid UUID;
BEGIN
  SELECT id INTO v_admin_uid
  FROM auth.users
  WHERE lower(email) = 'tieule2k5@gmail.com'
  LIMIT 1;

  IF v_admin_uid IS NULL THEN
    RAISE EXCEPTION 'Chưa tìm thấy tài khoản tieule2k5@gmail.com trong auth.users. Hãy đăng ký tài khoản này trước rồi chạy lại lệnh SQL!';
  END IF;

  INSERT INTO public.admin_users (user_id, granted_note)
  VALUES (v_admin_uid, 'Owner Admin (tieule2k5@gmail.com) granted manually via SQL')
  ON CONFLICT (user_id) DO NOTHING;

  RAISE NOTICE 'Đã gán quyền Admin thành công cho tieule2k5@gmail.com (UID: %)', v_admin_uid;
END;
$$;
