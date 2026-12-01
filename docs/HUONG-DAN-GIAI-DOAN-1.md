# 📘 HƯỚNG DẪN CÀI ĐẶT GIAI ĐOẠN 1 (CHO NGƯỜI KHÔNG RÀNH KỸ THUẬT)

Tài liệu này hướng dẫn bạn từng bước thiết lập cơ sở dữ liệu **Supabase**, cấu hình gửi email (**SMTP**), đặt đường dẫn xác thực (**Site URL & Redirect URLs**), gán quyền Admin cho `tieule2k5@gmail.com` và tạo sẵn tài khoản kiểm thử `chotieu`.

---

## Bước 1: Tạo 2 Project Supabase tách biệt (Thử nghiệm & Chạy thật)
> **Vì sao cần 2 project?** Để khi sửa code hoặc chạy thử nghiệm không bao giờ làm hỏng hay xóa nhầm dữ liệu của học viên thật.

1. Mở [https://supabase.com/dashboard](https://supabase.com/dashboard) và đăng nhập (nhớ bật xác thực 2 bước 2FA cho tài khoản Supabase của bạn).
2. Bấm nút xanh **New project** tạo project thứ nhất:
   - **Name**: `hsk-dragon-quest-dev` *(dùng cho máy cá nhân & nhánh Preview)*.
   - **Database Password**: bấm **Generate a password**, lưu mật khẩu này vào trình quản lý mật khẩu an toàn.
   - **Region**: chọn **Southeast Asia (Singapore)** để tốc độ về Việt Nam nhanh nhất.
   - **Pricing Plan**: **Free ($0/tháng)**.
3. Lặp lại thao tác trên để tạo project thứ hai tên là **`hsk-dragon-quest-prod`** *(dùng riêng cho tên miền Production chính thức `https://hsk-dragon-quest.vercel.app`)*.
4. Trong mỗi project, vào menu trái **Project Settings (biểu tượng bánh răng ⚙️) → API**:
   - Sao chép **Project URL** → đây là `SUPABASE_URL`.
   - Tại mục *Project API keys*:
     - Sao chép khóa **`anon` `public`** → đây là `SUPABASE_ANON_KEY`.
     - Bấm **Reveal** ở dòng **`service_role` `secret`** và sao chép → đây là `SUPABASE_SERVICE_ROLE_KEY` *(⚠️ Khóa tối mật, tuyệt đối không gửi cho ai và chỉ dán vào phần biến môi trường máy chủ Vercel)*.

---

## Bước 2: Chạy File Khởi Tạo Bảng & Bảo Mật RLS (Migration SQL)
Thực hiện lần lượt trên cả `hsk-dragon-quest-dev` và `hsk-dragon-quest-prod`:

1. Trên thanh menu trái của Supabase Dashboard, bấm **SQL Editor** → bấm **+ New query**.
2. Mở file `supabase/migrations/20261121000000_init_panda_hsk.sql` trên máy bạn, sao chép toàn bộ nội dung dán vào ô SQL Editor rồi bấm nút xanh **Run** (góc dưới bên phải). Đợi báo *Success*.
3. Bấm **+ New query** lần nữa, sao chép toàn bộ nội dung file `supabase/migrations/20261201000000_phase1_security_auth_rls.sql`, dán vào rồi bấm **Run**.
4. **Kiểm tra chứng minh bảo mật RLS ngay tại chỗ**:
   - Bấm **+ New query**, dán nội dung file `supabase/tests/rls_security_test.sql` rồi bấm **Run**.
   - Ở tab **Messages** phía dưới sẽ hiện: `✅ ALL 5 RLS & PRIVILEGE SECURITY TESTS PASSED!` *(Toàn bộ dữ liệu thử tự động hoàn tác `ROLLBACK`, không để lại rác trong bảng)*.

---

## Bước 3: Đặt đúng Site URL & Redirect URLs (Rất quan trọng!)
Nếu điền sai bước này, link xác minh email, quên mật khẩu và đăng nhập Google sẽ báo lỗi.

Vào menu trái **Authentication → URL Configuration**:

### A. Trên project `hsk-dragon-quest-prod` (Chạy thật):
- **Site URL**:
  ```text
  https://hsk-dragon-quest.vercel.app
  ```
- **Redirect URLs** → bấm **Add URL** và thêm:
  ```text
  https://hsk-dragon-quest.vercel.app/api/auth?action=callback
  ```

### B. Trên project `hsk-dragon-quest-dev` (Chạy thử máy cá nhân / Preview):
- **Site URL**:
  ```text
  http://localhost:3000
  ```
- **Redirect URLs** → thêm:
  ```text
  http://localhost:3000/api/auth?action=callback
  https://*-tieu151.vercel.app/api/auth?action=callback
  ```
- Bấm **Save changes**.

---

## Bước 4: Cấu hình Gửi Email Riêng (Custom SMTP)
> **Theo tài liệu chính thức của Supabase**: Dịch vụ gửi email mặc định của Supabase chỉ cho phép tối đa **2 email/giờ** (chỉ để thử nội bộ). Với khoảng 100 người dùng, chỉ cần 3 người đăng ký cùng lúc là người thứ 3 không nhận được email xác minh!

Cách cấu hình miễn phí với **Brevo** (miễn phí **300 email/ngày = ~9.000 email/tháng**, không bắt buộc mua tên miền riêng ngay) hoặc **Resend** (miễn phí **3.000 email/tháng** nếu có tên miền):

### Cách dễ nhất khi dùng tên miền miễn phí `.vercel.app` — Dùng Brevo SMTP:
1. Đăng ký miễn phí tại [https://www.brevo.com](https://www.brevo.com) bằng email của bạn và xác minh địa chỉ người gửi (**Senders & IP → Senders**).
2. Vào góc phải trên cùng Brevo → **SMTP & API → tab SMTP**:
   - **SMTP Server**: `smtp-relay.brevo.com`
   - **Port**: `587`
   - **Login**: địa chỉ email đăng nhập Brevo của bạn.
   - Bấm **Generate a new SMTP key** → sao chép mã khóa SMTP (chỉ hiện 1 lần).
3. Quay lại Supabase Dashboard → **Authentication → Emails → tab SMTP Settings**:
   - Bật công tắc **Enable Custom SMTP**.
   - **Sender email**: địa chỉ người gửi đã xác minh trên Brevo.
   - **Sender name**: `HSK Dragon Quest`
   - **Host**: `smtp-relay.brevo.com`
   - **Port number**: `587`
   - **Username**: giá trị *Login* bên Brevo.
   - **Password**: dán *SMTP key* vừa tạo.
   - Bấm **Save**.
4. Cũng trong mục **Authentication → Sign In / Providers → Email**:
   - Đảm bảo **Confirm email** đang **BẬT (ON)**.
   - Đặt **Minimum password length** = `10`.
   *(Lưu ý: Nút "Prevent use of leaked passwords" trên Supabase chỉ mở cho gói trả phí Pro, nhưng code máy chủ `api/auth.js` của chúng ta đã tích hợp sẵn bộ kiểm tra mật khẩu lộ HaveIBeenPwned miễn phí để bảo vệ bạn ngay trên gói Free!).*

---

## Bước 5: Bật Đăng nhập Google trên Supabase
1. Mở [Google Cloud Console → Credentials](https://console.cloud.google.com/apis/credentials).
2. Bấm **+ CREATE CREDENTIALS → OAuth client ID → Web application**.
3. Tại mục **Authorized redirect URIs**, mở Supabase Dashboard (**Authentication → Sign In / Providers → Google**) để sao chép dòng **Callback URL (for OAuth)** (có dạng `https://<ma-project>.supabase.co/auth/v1/callback`) dán vào Google Cloud Console rồi bấm **Create**.
4. Sao chép **Client ID** và **Client Secret** từ Google dán ngược lại vào mục **Google** trong Supabase Dashboard → bật **Enable Sign in with Google** → bấm **Save**.

---

## Bước 6: Gán quyền Admin duy nhất cho `tieule2k5@gmail.com`
1. Mở trang web của bạn, đăng ký tài khoản bằng email **`tieule2k5@gmail.com`** và bấm link xác nhận trong hộp thư Gmail.
2. Mở **Supabase Dashboard → SQL Editor → + New query**, dán nội dung file `supabase/seed_admin_manual.sql` rồi bấm **Run**.
3. Màn hình báo `Đã gán quyền Admin thành công cho tieule2k5@gmail.com` là hoàn tất! *(Không bất kỳ ai khác có thể tự nâng quyền qua giao diện hay API).*

---

## Bước 7: Tạo sẵn tài khoản kiểm thử `chotieu` (Không lưu mật khẩu vào code)
Trên máy của bạn, sau khi tạo file `.env` (chứa `SUPABASE_URL` và `SUPABASE_SERVICE_ROLE_KEY`), mở PowerShell tại thư mục dự án và chạy:

```powershell
$env:SEED_USERNAME="chotieu"
$env:SEED_EMAIL="tieule2k5+chotieu@gmail.com"
$env:SEED_PASSWORD="<nhap_mat_khau_cua_ban_tai_day>"
npm run provision:user
```
*(Mẹo: Địa chỉ `tieule2k5+chotieu@gmail.com` là bí danh hộp thư hợp lệ của Gmail — mọi thư gửi tới địa chỉ này sẽ tự động rơi thẳng vào hộp thư `tieule2k5@gmail.com` của bạn mà vẫn tách riêng với tài khoản Admin chính!).*
Sau khi chạy xong, người dùng có thể gõ thẳng `chotieu` vào ô **Email hoặc Tên đăng nhập** để đăng nhập!
