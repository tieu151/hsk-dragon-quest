// Kiểm thử Giai đoạn 1 (Client & Store):
// - Xóa tự động mật khẩu lưu dạng thường cũ trong localStorage (panda_hsk_auth_vault_v2)
// - Hàm nhập tiến độ cũ chạy MỘT LẦN, có validate, KHÔNG ghi đè nếu tài khoản đã có tiến độ
// - Sư Phụ AI & Kho từ vựng HSK 1–9 hoạt động đầy đủ

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const memStorage = new Map();
globalThis.localStorage = {
  get length() {
    return memStorage.size;
  },
  key: (i) => Array.from(memStorage.keys())[i] ?? null,
  getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
  setItem: (k, v) => memStorage.set(String(k), String(v)),
  removeItem: (k) => memStorage.delete(String(k)),
  clear: () => memStorage.clear()
};
globalThis.window = {
  localStorage: globalThis.localStorage,
  addEventListener: () => {}
};
Object.defineProperty(globalThis, 'navigator', {
  value: { onLine: true },
  writable: true,
  configurable: true
});

// Giả lập dữ liệu mật khẩu dạng thường nguy hiểm từ phiên bản cũ còn sót trên máy
globalThis.localStorage.setItem(
  'panda_hsk_auth_vault_v2',
  JSON.stringify({ olduser: { passwordPlain: 'OldLeakyPass123' } })
);
globalThis.localStorage.setItem('panda_hsk_active_session_v2', '{"username":"olduser"}');
globalThis.localStorage.setItem('panda_hsk_cloud_cache_v1_uid_old', '{"profile":{"xp":999}}');

let cloudProgressMock = {
  profile: { display_name: 'Chợ Tiêu', avatar_url: '🐉', current_hsk_level: 1, migrated_from_local: false },
  progress: { xp: 0, coins: 0, current_streak: 0, longest_streak: 0 },
  vocab: [],
  customDecks: [],
  exams: [],
  badges: [],
  dailyStats: []
};
let importLegacyCalls = 0;

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.includes('/api/progress')) {
    if ((init.method || 'GET').toUpperCase() === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, ...cloudProgressMock })
      };
    }
    const body = JSON.parse(init.body || '{}');
    if (body.action === 'import-legacy') {
      importLegacyCalls += 1;
      if (cloudProgressMock.progress.xp > 0 || cloudProgressMock.profile.migrated_from_local) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: false, skipped: true, error: 'Không ghi đè dữ liệu đã có' })
        };
      }
      cloudProgressMock.profile.migrated_from_local = true;
      cloudProgressMock.progress.xp = body.legacyState.profile.xp;
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { ok: true, migrated_words: 1 } })
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  }
  if (u.includes('/data/')) {
    const cleanRel = u.replace(/^\.\//, '');
    const full = path.resolve(cleanRel);
    if (fs.existsSync(full)) {
      const text = fs.readFileSync(full, 'utf8');
      return { ok: true, status: 200, text: async () => text };
    }
    return { ok: false, status: 404, text: async () => '' };
  }
  return { ok: false, status: 404, json: async () => ({}) };
};

const { purgeInsecureLegacyAuthKeys, validateNewPassword, validateEmail } = await import(
  '../js/services/supabase-client.js'
);
const { store } = await import('../js/storage/db.js');
const { dataLoader } = await import('../js/data/loader.js');
const { countWordsByLevel } = await import('../js/data/vocab-stats.js');
const { default: chatHandler } = await import('../api/chat.js');

// 1. Chứng minh toàn bộ khóa mật khẩu cũ không an toàn đã bị xóa sạch ngay khi khởi động
purgeInsecureLegacyAuthKeys();
assert.equal(globalThis.localStorage.getItem('panda_hsk_auth_vault_v2'), null, 'Phải xóa sạch kho mật khẩu cũ');
assert.equal(globalThis.localStorage.getItem('panda_hsk_active_session_v2'), null);
assert.equal(globalThis.localStorage.getItem('panda_hsk_cloud_cache_v1_uid_old'), null);

// 2. Kiểm tra client validation (mật khẩu >= 10 ký tự & email chuẩn)
assert.equal(validateEmail('tieule2k5@gmail.com').ok, true);
assert.equal(validateEmail('not-an-email').ok, false);
assert.equal(validateNewPassword('Short1234').ok, false, '9 ký tự phải bị từ chối');
assert.equal(validateNewPassword('StrongPass10').ok, true, '12 ký tự có chữ + số hợp lệ');

// 3. Kiểm tra hàm nhập tiến độ cũ 1 lần (Mục 1.5):
// - Khi tài khoản mới chưa có tiến độ -> phát hiện & cho nhập 1 lần
globalThis.localStorage.setItem(
  'panda_hsk_guest_state_v1',
  JSON.stringify({
    profile: { xp: 240, coins: 30, activeWorld: 2 },
    srs: { '你好': { streak: 3, reviews: 3 } },
    customDecks: [{ id: 'd1', title: '<b>Bộ thẻ</b>', words: [{ hanzi: '学习', pinyin: 'xuéxí', meaning: 'học tập' }] }]
  })
);

await store.bindUser({ id: 'uid-real-1', email: 'tieule2k5+chotieu@gmail.com', username: 'chotieu' });
const pending = store.detectPendingLocalProgress();
assert.ok(Array.isArray(pending) && pending.length === 1, 'Phải phát hiện tiến độ khách hợp lệ');
assert.equal(pending[0].state.customDecks[0].title, 'bBộ thẻ/b', 'Đã lọc ký tự HTML nguy hiểm khi validate');

const imp1 = await store.importLegacyProgressOnce(pending[0]);
assert.equal(imp1.ok, true);
assert.equal(importLegacyCalls, 1);
assert.equal(store.state.profile.xp, 240);

// Gọi lại lần 2 -> không còn hiện đề xuất nhập nữa (chỉ chạy MỘT LẦN)
assert.equal(store.detectPendingLocalProgress(), null, 'Chỉ được phép chạy nhập tiến độ cũ đúng 1 lần!');

// Nếu tài khoản đã có tiến độ sẵn trên mây -> tuyệt đối không cho ghi đè!
globalThis.localStorage.setItem(
  'panda_hsk_guest_state_v1',
  JSON.stringify({ profile: { xp: 999 }, srs: { '谢谢': { streak: 4, reviews: 4 } } })
);
const impBlocked = await store.importLegacyProgressOnce({
  source: 'guest',
  state: { profile: { xp: 999 }, srs: { '谢谢': { streak: 4, reviews: 4 } } }
});
assert.equal(impBlocked.ok, false, 'Không được ghi đè khi tài khoản đã có tiến độ!');
assert.equal(impBlocked.skipped, true);

// 4. Kiểm tra Sư Phụ AI và Kho từ vựng HSK 1–9 vẫn hoạt động hoàn hảo
let chatPayload = {};
await chatHandler(
  { method: 'POST', headers: { 'x-panda-user': 'chotieu' }, body: { message: 'chào trong tiếng trung là gì ?' } },
  {
    setHeader: () => {},
    status: () => ({ json: (o) => { chatPayload = o; } })
  }
);
assert.ok(chatPayload.reply && chatPayload.reply.includes('你好'));

const words = await dataLoader.init(true);
assert.ok(words.length > 10000, `Kho từ HSK 1-9 phải đầy đủ, hiện có ${words.length} từ`);
for (let lv = 1; lv <= 9; lv++) {
  assert.ok(countWordsByLevel(words, lv) > 0, `HSK ${lv} không được rỗng`);
}

console.log(`✅ ALL CLIENT SECURITY, 1-TIME LEGACY IMPORT & VOCAB CHECKS PASSED! (${words.length} words)`);
