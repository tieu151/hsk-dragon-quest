# 📘 HƯỚNG DẪN CÀI ĐẶT GIAI ĐOẠN 1 (DÙNG CHO 1 DỰ ÁN DUY NHẤT)

Tài liệu này đã được rút gọn để bạn làm trên **1 Project Supabase duy nhất** kết nối với **1 Project Vercel duy nhất** (`https://hsk-dragon-quest.vercel.app`), hoàn toàn thao tác bằng chuột trên trình duyệt, không cần tách môi trường thử nghiệm phức tạp.

---

## Bước 1: Tạo 1 Project Supabase duy nhất & lấy 3 mã khóa
*(Nếu bạn đã tạo sẵn 1 project Supabase rồi thì bỏ qua mục 1–3, vào thẳng mục 4 để lấy mã khóa).*

1. Mở [https://supabase.com/dashboard](https://supabase.com/dashboard) và đăng nhập.
2. Bấm nút xanh **New project**:
   - **Name**: `hsk-dragon-quest`
   - **Database Password**: bấm **Generate a password** (lưu lại mật khẩu này vào nơi an toàn).
   - **Region**: chọn **Southeast Asia (Singapore)** (gần Việt Nam nhất, tải nhanh nhất).
   - **Pricing Plan**: **Free ($0/tháng)** → bấm **Create new project** và đợi khoảng 1 phút cho khởi tạo xong.
3. Nhìn thanh menu bên trái của Supabase, bấm biểu tượng bánh răng **Project Settings (⚙️) → chọn mục API** (hoặc **Data API** / **API Keys**):
   - Sao chép **Project URL** (có dạng `https://xxxx.supabase.co`) → đây là **`SUPABASE_URL`**.
   - Sao chép khóa **`anon` / `public`** → đây là **`SUPABASE_ANON_KEY`**.
   - Ở dòng **`service_role` / `secret`**, bấm **Reveal** rồi sao chép → đây là **`SUPABASE_SERVICE_ROLE_KEY`** *(⚠️ Khóa bí mật chỉ dán vào Vercel ở Bước 2, tuyệt đối không gửi cho ai)*.

---

## Bước 2: Điền 4 Biến Môi Trường vào Vercel
1. Mở [https://vercel.com/dashboard](https://vercel.com/dashboard) → bấm vào dự án **`hsk-dragon-quest`**.
2. Bấm tab **Settings** (trên thanh ngang) → chọn **Environment Variables** (menu bên trái).
3. Lần lượt thêm **4 dòng** dưới đây (ở mỗi dòng, nhớ **tích chọn cả 3 ô `Production`, `Preview`, `Development`** để mọi đường link của dự án đều dùng chung đúng 1 cơ sở dữ liệu duy nhất):

| Tên biến (Key) | Giá trị điền vào (Value) |
| :--- | :--- |
| `SUPABASE_URL` | Dán *Project URL* lấy ở Bước 1 |
| `SUPABASE_ANON_KEY` | Dán khóa *`anon` `public`* lấy ở Bước 1 |
| `SUPABASE_SERVICE_ROLE_KEY` | Dán khóa *`service_role` `secret`* lấy ở Bước 1 |
| `SITE_URL` | `https://hsk-dragon-quest.vercel.app` |

4. Bấm **Save**. Sau khi lưu xong, qua tab **Deployments** trên Vercel → bấm dấu **`⋯`** ở bản deploy mới nhất → chọn **Redeploy** để Vercel nhận 4 biến vừa điền.

---

## Bước 3: Chạy 2 File SQL Tạo Bảng & Bảo Mật Dữ Liệu
1. Quay lại trang quản lý **Supabase** của dự án → nhìn menu trái bấm **SQL Editor** → bấm **+ New query**.
2. Mở file `supabase/migrations/20261121000000_init_panda_hsk.sql` trong thư mục dự án trên máy bạn → copy toàn bộ nội dung dán vào ô trắng trên Supabase → bấm nút xanh **Run** (góc dưới phải). Chờ hiện chữ *Success*.
3. Bấm **+ New query** lần nữa → copy toàn bộ nội dung file `supabase/migrations/20261201000000_phase1_security_auth_rls.sql` dán vào → bấm **Run**. Chờ hiện chữ *Success*.
4. *(Tùy chọn kiểm tra nhanh)*: Bấm **+ New query** → dán nội dung file `supabase/tests/rls_security_test.sql` → bấm **Run**. Thấy dòng báo `✅ ALL 5 RLS & PRIVILEGE SECURITY TESTS PASSED!` ở mục *Messages* là toàn bộ hàng rào bảo mật đã khóa chặt thành công!

---

## Bước 4: Đặt Đường Dẫn Xác Thực (Site URL & Redirect URLs)
Nếu bỏ sót bước này, khi bấm link xác nhận trong email hoặc đăng nhập Google sẽ bị báo lỗi chuyển hướng.

1. Trên menu trái **Supabase**, vào **Authentication → URL Configuration**.
2. Tại ô **Site URL**, điền đúng tên miền cố định của bạn:
   ```text
   https://hsk-dragon-quest.vercel.app
   ```
3. Tại mục **Redirect URLs**, bấm **Add URL** và thêm lần lượt 2 dòng sau (để chạy được trên cả tên miền chính lẫn link nhánh Vercel):
   ```text
   https://hsk-dragon-quest.vercel.app/api/auth?action=callback
   https://*-tieu151.vercel.app/api/auth?action=callback
   ```
4. Bấm **Save changes**.

---

## Bước 5: Cấu Hình Gửi Email Xác Minh (SMTP Miễn Phí) & Đăng Nhập Google

### 5A. Gửi email xác minh bằng Brevo (Miễn phí 300 email/ngày)
> **Lý do**: Mặc định Supabase chỉ cho gửi **2 email/giờ** nên người thứ 3 đăng ký sẽ không nhận được thư kích hoạt.

1. Tạo tài khoản miễn phí tại [https://www.brevo.com](https://www.brevo.com) (bằng Gmail của bạn) → vào **Senders & IP → Senders** xác nhận địa chỉ email gửi đi.
2. Bấm vào tên tài khoản ở góc trên bên phải Brevo → chọn **SMTP & API** → qua tab **SMTP** → bấm **Generate a new SMTP key** và copy mã hiện ra.
3. Quay lại **Supabase → Authentication → Emails → tab SMTP Settings** → bật **Enable Custom SMTP** và điền:
   - **Sender email**: email bạn vừa xác minh trên Brevo
   - **Sender name**: `HSK Dragon Quest`
   - **Host**: `smtp-relay.brevo.com`
   - **Port number**: `587`
   - **Username**: dòng *Login* hiển thị trong trang SMTP của Brevo
   - **Password**: dán mã *SMTP key* vừa copy
   - Bấm **Save**.
4. Vào **Authentication → Sign In / Providers → Email**: kiểm tra mục **Confirm email** đang **BẬT**, và ô **Minimum password length** điền số `10` → bấm **Save**.

### 5B. Bật Đăng nhập bằng Google
1. Trong **Supabase → Authentication → Sign In / Providers → Google**, copy đường dẫn **Callback URL (for OAuth)** (có dạng `https://xxxx.supabase.co/auth/v1/callback`).
2. Mở [Google Cloud Console → Credentials](https://console.cloud.google.com/apis/credentials) → bấm **+ CREATE CREDENTIALS → OAuth client ID → Web application** → dán đường dẫn vừa copy vào mục **Authorized redirect URIs** → bấm **Create**.
3. Copy **Client ID** và **Client Secret** Google cấp, dán ngược lại vào mục **Google** trên Supabase → bật **Enable Sign in with Google** → bấm **Save**.

---

## Bước 6: Cấp Quyền Quản Trị (Admin) Duy Nhất Cho `tieule2k5@gmail.com`
1. Mở trang web của bạn, bấm **Đăng ký mới** bằng email chính chủ **`tieule2k5@gmail.com`** rồi mở Gmail bấm link xác nhận.
2. Vào **Supabase → SQL Editor → + New query**, copy nội dung trong file `supabase/seed_admin_manual.sql` dán vào rồi bấm **Run**.
3. Hiện thông báo `Đã gán quyền Admin thành công cho tieule2k5@gmail.com` là xong!

---

## Bước 7: Tạo Sẵn Tài Khoản Người Dùng `chotieu` (Làm Ngay Trên Web Không Cần Gõ Lệnh)
1. Vào **Supabase → Authentication → Users** → bấm nút xanh **Add user** (góc trên bên phải) → chọn **Create new user**:
   - **Email Address**: `tieule2k5+chotieu@gmail.com` *(đây là bí danh hộp thư phụ hợp lệ của Gmail, mọi thông báo vẫn gửi về hộp thư `tieule2k5@gmail.com` của bạn nhưng tách riêng khỏi tài khoản Admin chính)*.
   - **User Password**: nhập mật khẩu bạn đã chọn cho tài khoản này.
   - Tích chọn ô ✅ **Auto Confirm User**.
   - Bấm **Create user**.
2. Vào **Supabase → SQL Editor → + New query**, dán 4 dòng lệnh ngắn sau rồi bấm **Run** để gắn tên đăng nhập `chotieu`:
   ```sql
   UPDATE public.profiles
   SET username = 'chotieu', display_name = 'Chợ Tiêu'
   WHERE lower(email) = 'tieule2k5+chotieu@gmail.com';
   ```
3. **Hoàn tất!** Từ giờ trên trang web, bạn chỉ cần gõ **`chotieu`** và mật khẩu vào ô Đăng nhập là vào thẳng tài khoản, dữ liệu lưu vĩnh viễn trên Supabase không bao giờ tự mất nữa!
