// HSK Dragon Quest — Cloud Store (Đồng bộ qua /api/progress với Cookie httpOnly + RLS)
import { extractUsernameFromUser, purgeInsecureLegacyAuthKeys } from '../services/supabase-client.js';
import { validateLegacyStateClient } from '../validation/client-schemas.js';

const GUEST_STORAGE_KEY = 'panda_hsk_guest_state_v1';
const LEGACY_ACCOUNTS_KEY = 'panda_hsk_accounts_v1';
const MIGRATION_DONE_PREFIX = 'hsk_dq_legacy_imported_v2_';

function createDefaultState(name = 'Khách', avatar = '🐼') {
  return {
    version: 2,
    profile: {
      name,
      avatar,
      xp: 0,
      coins: 0,
      streak: 0,
      longestStreak: 0,
      activeWorld: 1,
      lastStudyDate: null,
      hideOnLeaderboard: false,
      dailyGoalMinutes: 15
    },
    dailyGoal: { targetWords: 15 },
    reminder: { enabled: false, time: '20:00', email: '' },
    srs: {},
    customDecks: [],
    examHistory: [],
    inProgressExam: null,
    badges: [],
    dailyStats: [],
    watchedVideos: [],
    arenaStats: { bestScore: 0, wins: 0, badges: [] },
    settings: { theme: 'light' },
    errorReports: []
  };
}

function safeReadLocal(key) {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function safeWriteLocal(key, value) {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function safeRemoveLocal(key) {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return;
  try {
    window.localStorage.removeItem(key);
  } catch {}
}

export function hasMeaningfulProgress(st) {
  if (!st || typeof st !== 'object') return false;
  const wordCount = Object.keys(st.srs || {}).length;
  const xp = Number(st.profile?.xp || 0);
  const coins = Number(st.profile?.coins || 0);
  const decks = Array.isArray(st.customDecks) ? st.customDecks.length : 0;
  return wordCount > 0 || xp > 0 || coins > 0 || decks > 0;
}

class CloudStore {
  constructor() {
    purgeInsecureLegacyAuthKeys();
    this.user = null;
    this.currentUsername = null;
    this.state = this.loadGuestState();
    this.syncStatus = 'guest';
    this.syncListeners = new Set();
    this.dirtyWords = new Set();
    this.lastSyncedSnapshot = { xp: 0, coins: 0, examCount: 0, reportCount: 0 };
    this.saveTimer = null;
    this.pendingSync = false;

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', () => {
        if (!this.user) {
          this.setSyncStatus('guest');
          return;
        }
        if (this.pendingSync || this.dirtyWords.size > 0) this.flushToCloud();
        else this.setSyncStatus('saved');
      });
      window.addEventListener('offline', () => {
        this.setSyncStatus(this.user ? 'offline' : 'guest');
      });
    }
  }

  loadGuestState() {
    const saved = safeReadLocal(GUEST_STORAGE_KEY);
    const base = createDefaultState('Khách', '🐼');
    if (!saved || typeof saved !== 'object') return base;
    return {
      ...base,
      ...saved,
      profile: { ...base.profile, ...(saved.profile || {}), name: 'Khách' },
      dailyGoal: { ...base.dailyGoal, ...(saved.dailyGoal || {}) },
      reminder: { ...base.reminder, ...(saved.reminder || {}) },
      settings: { ...base.settings, ...(saved.settings || {}) }
    };
  }

  saveGuestState() {
    safeWriteLocal(GUEST_STORAGE_KEY, this.state);
  }

  clearGuestState() {
    safeRemoveLocal(GUEST_STORAGE_KEY);
  }

  clearUserLocalCache() {
    purgeInsecureLegacyAuthKeys();
  }

  onSyncStatus(fn) {
    this.syncListeners.add(fn);
    fn(this.syncStatus);
    return () => this.syncListeners.delete(fn);
  }

  setSyncStatus(status) {
    this.syncStatus = status;
    this.syncListeners.forEach((fn) => {
      try {
        fn(status);
      } catch {}
    });
  }

  async bindUser(user) {
    this.user = user;
    if (!user) {
      this.currentUsername = null;
      this.dirtyWords.clear();
      this.pendingSync = false;
      this.state = this.loadGuestState();
      this.setSyncStatus('guest');
      return;
    }
    this.currentUsername = extractUsernameFromUser(user);
    const metaName = user.displayName || user.user_metadata?.display_name || this.currentUsername;
    const metaAvatar = user.avatar || user.user_metadata?.avatar_url || '🐼';
    this.state = createDefaultState(metaName, metaAvatar);
    await this.loadFromCloud();
  }

  hasCloudProgress() {
    if (!this.user) return false;
    return (
      Boolean(this.user.migratedFromLocal) ||
      Number(this.state.profile?.xp || 0) > 0 ||
      Object.keys(this.state.srs || {}).length > 0 ||
      (this.state.examHistory || []).length > 0
    );
  }

  async loadFromCloud() {
    if (!this.user) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.setSyncStatus('offline');
      return;
    }

    this.setSyncStatus('syncing');
    try {
      const res = await fetch('./api/progress', {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store'
      });
      if (!res.ok) {
        this.setSyncStatus('error');
        return;
      }
      const data = await res.json();
      if (!data?.ok) {
        this.setSyncStatus('error');
        return;
      }

      if (data.profile) {
        this.state.profile.name = data.profile.display_name || this.state.profile.name;
        this.state.profile.avatar = data.profile.avatar_url || this.state.profile.avatar;
        this.state.profile.activeWorld = Number(data.profile.current_hsk_level || 1);
        this.state.profile.hideOnLeaderboard = Boolean(data.profile.hide_on_leaderboard);
        this.state.profile.dailyGoalMinutes = Number(data.profile.daily_goal_minutes || 15);
        this.state.settings.theme = data.profile.theme || 'light';
        this.user.migratedFromLocal = Boolean(data.profile.migrated_from_local);
      }

      if (data.progress) {
        this.state.profile.xp = Number(data.progress.xp || 0);
        this.state.profile.coins = Number(data.progress.coins || 0);
        this.state.profile.streak = Number(data.progress.current_streak || 0);
        this.state.profile.longestStreak = Number(data.progress.longest_streak || 0);
        this.state.profile.lastStudyDate = data.progress.last_study_date || null;
      }

      const cloudSrs = {};
      if (Array.isArray(data.vocab)) {
        data.vocab.forEach((row) => {
          cloudSrs[row.word_id] = {
            streak: Number(row.srs_streak || 0),
            reviews: Number(row.correct_count || 0) + Number(row.wrong_count || 0),
            lastReview: row.last_reviewed_at ? String(row.last_reviewed_at).slice(0, 10) : null,
            status: row.status
          };
        });
      }
      this.state.srs = cloudSrs;

      if (Array.isArray(data.customDecks)) {
        this.state.customDecks = data.customDecks.map((d) => ({
          id: d.client_deck_id || d.id,
          dbId: d.id,
          title: d.title,
          words: Array.isArray(d.words) ? d.words : []
        }));
      }

      if (Array.isArray(data.exams)) {
        const submitted = data.exams.filter((e) => e.status === 'submitted');
        const draft = data.exams.find((e) => e.status === 'in_progress' && e.draft_state);
        this.state.examHistory = submitted.map((e) => ({
          level: e.hsk_level,
          examId: e.exam_code,
          score: Number(e.total_score || 0),
          maxScore: Number(e.max_score || 100),
          passed: Boolean(e.passed),
          date: e.submitted_at ? new Date(e.submitted_at).toLocaleDateString('vi-VN') : ''
        }));
        if (draft?.draft_state) this.state.inProgressExam = draft.draft_state;
      }

      if (Array.isArray(data.badges)) this.state.badges = data.badges;
      if (Array.isArray(data.dailyStats)) this.state.dailyStats = data.dailyStats;

      this.lastSyncedSnapshot = {
        xp: this.state.profile.xp,
        coins: this.state.profile.coins,
        examCount: this.state.examHistory.length,
        reportCount: (this.state.errorReports || []).length
      };
      this.setSyncStatus('saved');
    } catch {
      this.setSyncStatus('error');
    }
  }

  save() {
    if (!this.user) {
      this.saveGuestState();
      this.setSyncStatus('guest');
      return;
    }
    this.pendingSync = true;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.setSyncStatus('offline');
      return;
    }
    this.setSyncStatus('syncing');
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flushToCloud(), 800);
  }

  async flushToCloud() {
    if (!this.user) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.setSyncStatus('offline');
      return;
    }

    this.setSyncStatus('syncing');
    try {
      const xpDelta = Math.max(0, Math.min(150, (this.state.profile.xp || 0) - (this.lastSyncedSnapshot.xp || 0)));
      const coinsDelta = Math.max(0, Math.min(60, (this.state.profile.coins || 0) - (this.lastSyncedSnapshot.coins || 0)));

      const vocabBatch = Array.from(this.dirtyWords)
        .slice(0, 200)
        .map((hz) => {
          const rec = this.state.srs[hz] || { streak: 0, reviews: 1 };
          return {
            word_id: hz,
            streak: Math.max(0, Number(rec.streak || 0)),
            reviews: Math.max(1, Number(rec.reviews || 1))
          };
        });

      const exams = this.state.examHistory || [];
      const latestExam =
        exams.length > this.lastSyncedSnapshot.examCount && exams[0]?.examId
          ? {
              level: Number(exams[0].level || 1),
              examId: String(exams[0].examId),
              skillScores: exams[0].skillScores || {},
              score: Number(exams[0].score || 0),
              maxScore: Number(exams[0].maxScore || 100),
              passed: Boolean(exams[0].passed),
              durationSeconds: Number(exams[0].durationSeconds || 600),
              answers: exams[0].answers || {}
            }
          : undefined;

      const reports = this.state.errorReports || [];
      const contentReport =
        reports.length > this.lastSyncedSnapshot.reportCount && reports[0]
          ? {
              target: String(reports[0].target || 'Chung').slice(0, 160),
              desc: String(reports[0].desc || '').slice(0, 2000)
            }
          : undefined;

      const body = {
        action: 'sync',
        profile: {
          name: String(this.state.profile.name || this.currentUsername || 'Học viên').slice(0, 60),
          avatar: this.state.profile.avatar || '🐼',
          activeWorld: Number(this.state.profile.activeWorld || 1),
          hideOnLeaderboard: Boolean(this.state.profile.hideOnLeaderboard),
          theme: this.state.settings.theme === 'dark' ? 'dark' : 'light',
          dailyGoalMinutes: Number(this.state.profile.dailyGoalMinutes || 15)
        },
        ...(xpDelta > 0 || coinsDelta > 0
          ? { rewardDelta: { xpDelta, coinsDelta, wordsReviewed: vocabBatch.length } }
          : {}),
        ...(vocabBatch.length > 0 ? { vocabBatch } : {}),
        ...(Array.isArray(this.state.customDecks) && this.state.customDecks.length > 0
          ? { customDecks: this.state.customDecks }
          : {}),
        ...(latestExam ? { latestExam } : {}),
        ...(this.state.inProgressExam?.examId ? { inProgressExam: this.state.inProgressExam } : {}),
        ...(contentReport ? { contentReport } : {})
      };

      const res = await fetch('./api/progress', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });

      const out = await res.json().catch(() => ({}));
      if (!res.ok || !out?.ok) {
        this.setSyncStatus('error');
        return;
      }

      if (out.progress) {
        this.state.profile.xp = Number(out.progress.xp ?? this.state.profile.xp);
        this.state.profile.coins = Number(out.progress.coins ?? this.state.profile.coins);
        this.state.profile.streak = Number(out.progress.current_streak ?? this.state.profile.streak);
      }

      vocabBatch.forEach((b) => this.dirtyWords.delete(b.word_id));
      this.lastSyncedSnapshot = {
        xp: this.state.profile.xp,
        coins: this.state.profile.coins,
        examCount: exams.length,
        reportCount: reports.length
      };
      this.pendingSync = false;
      this.setSyncStatus('saved');
    } catch {
      this.setSyncStatus('error');
    }
  }

  /**
   * Mục 1.5: Phát hiện tiến độ học tập cũ trên trình duyệt.
   * Chỉ đề xuất nhập MỘT LẦN và CHỈ KHI tài khoản trên đám mây chưa có sẵn tiến độ (không ghi đè).
   */
  detectPendingLocalProgress() {
    if (!this.user || this.hasCloudProgress()) return null;

    const doneFlagKey = `${MIGRATION_DONE_PREFIX}${this.user.id}`;
    if (safeReadLocal(doneFlagKey)) return null;

    const found = [];
    const guestRaw = safeReadLocal(GUEST_STORAGE_KEY);
    const guestValidated = validateLegacyStateClient(guestRaw);
    if (guestValidated.ok && hasMeaningfulProgress(guestValidated.data)) {
      found.push({
        source: 'guest',
        username: 'khach',
        displayName: 'Tiến độ Chế độ Khách trên trình duyệt này',
        wordCount: Object.keys(guestValidated.data.srs || {}).length,
        xp: Number(guestValidated.data.profile?.xp || 0),
        state: guestValidated.data
      });
    }

    const legacyAccounts = safeReadLocal(LEGACY_ACCOUNTS_KEY);
    if (Array.isArray(legacyAccounts)) {
      legacyAccounts.forEach((acc) => {
        if (!acc?.username) return;
        const stRaw = safeReadLocal(`panda_hsk_state_${acc.username}`);
        const validated = validateLegacyStateClient(stRaw);
        if (validated.ok && hasMeaningfulProgress(validated.data)) {
          found.push({
            source: 'legacy',
            username: String(acc.username),
            displayName: String(acc.displayName || acc.username),
            wordCount: Object.keys(validated.data.srs || {}).length,
            xp: Number(validated.data.profile?.xp || 0),
            state: validated.data
          });
        }
      });
    }

    return found.length > 0 ? found : null;
  }

  /**
   * Mục 1.5: Nhập tiến độ cũ 1 lần sau khi người dùng xác nhận, có validate dữ liệu,
   * tuyệt đối không ghi đè nếu tài khoản đã có tiến độ.
   */
  async importLegacyProgressOnce(item) {
    if (!this.user || !item?.state) {
      return { ok: false, error: 'Không có dữ liệu hợp lệ để nhập.' };
    }
    if (this.hasCloudProgress()) {
      return {
        ok: false,
        skipped: true,
        error: 'Tài khoản đã có sẵn tiến độ trên hệ thống, không ghi đè dữ liệu hiện có.'
      };
    }

    const validated = validateLegacyStateClient(item.state);
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }

    try {
      const res = await fetch('./api/progress', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'import-legacy',
          legacyState: validated.data
        })
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body?.ok) {
        return {
          ok: false,
          skipped: Boolean(body?.skipped),
          error: body?.error || 'Không thể nhập tiến độ cũ.'
        };
      }

      safeWriteLocal(`${MIGRATION_DONE_PREFIX}${this.user.id}`, {
        importedAt: new Date().toISOString(),
        source: item.source
      });
      this.clearAllOldBrowserProgress();
      await this.loadFromCloud();
      return { ok: true };
    } catch {
      return { ok: false, error: 'Lỗi kết nối khi nhập tiến độ cũ.' };
    }
  }

  clearAllOldBrowserProgress() {
    this.clearGuestState();
    const legacyAccounts = safeReadLocal(LEGACY_ACCOUNTS_KEY);
    if (Array.isArray(legacyAccounts)) {
      legacyAccounts.forEach((acc) => {
        if (acc?.username) safeRemoveLocal(`panda_hsk_state_${acc.username}`);
      });
    }
    safeRemoveLocal(LEGACY_ACCOUNTS_KEY);
    purgeInsecureLegacyAuthKeys();
  }

  markLegacySkipped(clearOldData = true) {
    if (this.user) {
      safeWriteLocal(`${MIGRATION_DONE_PREFIX}${this.user.id}`, {
        skippedAt: new Date().toISOString()
      });
    }
    if (clearOldData) {
      this.clearAllOldBrowserProgress();
    }
  }
}

export const store = new CloudStore();
