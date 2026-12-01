// HSK Dragon Quest — API Đồng bộ Tiến độ & Nhập Dữ liệu Cũ 1 Lần (Cookie httpOnly + RLS)
import { syncPayloadSchema, formatZodError, ALLOWED_AVATARS } from '../lib/schemas.js';
import { getClientIp, verifyCsrfOrigin, checkRateLimit, parseJsonBody } from '../lib/security.js';
import { createSupabaseSsrClient, createSupabaseAdminClient } from '../lib/supabase-server.js';

function getQuery(req) {
  if (req.query && typeof req.query === 'object') return req.query;
  try {
    const u = new URL(req.url || '/', 'http://localhost');
    return Object.fromEntries(u.searchParams.entries());
  } catch {
    return {};
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const supabase = createSupabaseSsrClient(req, res);
  if (!supabase) {
    return res.status(503).json({
      ok: false,
      error: 'Máy chủ dữ liệu chưa được cấu hình (SUPABASE_URL / SUPABASE_ANON_KEY).'
    });
  }

  try {
    // 1. GET: Đọc bảng xếp hạng công khai hoặc toàn bộ tiến độ của người đang đăng nhập
    if (req.method === 'GET') {
      const q = getQuery(req);
      if (q.scope === 'leaderboard') {
        const { data, error } = await supabase.from('leaderboard_scores').select('*').limit(10);
        if (error) return res.status(200).json({ ok: true, leaderboard: [] });
        return res.status(200).json({ ok: true, leaderboard: data || [] });
      }

      const { data: userData, error: userErr } = await supabase.auth.getUser();
      if (userErr || !userData?.user) {
        return res.status(401).json({ ok: false, error: 'Vui lòng đăng nhập để tải tiến độ.' });
      }
      const uid = userData.user.id;

      const [profRes, progRes, vocabRes, decksRes, examsRes, badgesRes, statsRes] = await Promise.all([
        supabase.from('profiles').select('*').eq('id', uid).maybeSingle(),
        supabase.from('user_progress').select('*').eq('user_id', uid).maybeSingle(),
        supabase.from('vocab_progress').select('*').eq('user_id', uid),
        supabase.from('custom_decks').select('*').eq('user_id', uid).order('created_at', { ascending: false }),
        supabase.from('exam_attempts').select('*').eq('user_id', uid).order('created_at', { ascending: false }),
        supabase.from('user_badges').select('badge_code, awarded_at, badges(name, icon, description)').eq('user_id', uid),
        supabase.from('daily_stats').select('*').eq('user_id', uid).order('stat_date', { ascending: false }).limit(30)
      ]);

      if (profRes.data?.is_banned || profRes.data?.deleted_at) {
        return res.status(403).json({ ok: false, error: 'Tài khoản đã bị khóa.' });
      }

      return res.status(200).json({
        ok: true,
        profile: profRes.data || null,
        progress: progRes.data || null,
        vocab: vocabRes.data || [],
        customDecks: decksRes.data || [],
        exams: examsRes.data || [],
        badges: badgesRes.data || [],
        dailyStats: statsRes.data || []
      });
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ ok: false, error: 'Phương thức không được phép.' });
    }

    const csrf = verifyCsrfOrigin(req);
    if (!csrf.ok) {
      return res.status(403).json({ ok: false, error: csrf.error });
    }

    const bodyCheck = parseJsonBody(req, 128 * 1024);
    if (!bodyCheck.ok) {
      return res.status(bodyCheck.status).json({ ok: false, error: bodyCheck.error });
    }

    const parsed = syncPayloadSchema.safeParse(bodyCheck.data);
    if (!parsed.success) {
      return res.status(400).json({ ok: false, error: formatZodError(parsed.error) });
    }
    const payload = parsed.data;

    const ip = getClientIp(req);
    const adminClient = createSupabaseAdminClient();
    const allowed = await checkRateLimit(adminClient, `prog:${ip}`, 60, 60);
    if (!allowed) {
      return res.status(429).json({ ok: false, error: 'Thao tác đồng bộ quá nhanh. Vui lòng thử lại sau ít giây.' });
    }

    const { data: userData, error: userErr } = await supabase.auth.getUser();
    if (userErr || !userData?.user) {
      return res.status(401).json({ ok: false, error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' });
    }
    const uid = userData.user.id;

    // 2. Action: Xuất dữ liệu của chính người dùng
    if (payload.action === 'export') {
      const { data, error } = await supabase.rpc('rpc_export_my_data');
      if (error) return res.status(400).json({ ok: false, error: 'Không thể xuất dữ liệu lúc này.' });
      return res.status(200).json({ ok: true, data });
    }

    // 3. Action: Nhập tiến độ cũ từ localStorage (chạy 1 lần, không ghi đè nếu đã có tiến độ)
    if (payload.action === 'import-legacy') {
      if (!payload.legacyState) {
        return res.status(400).json({ ok: false, error: 'Không có dữ liệu tiến độ cũ để nhập.' });
      }
      const { data, error } = await supabase.rpc('rpc_migrate_local_data', {
        p_payload: payload.legacyState
      });
      if (error) {
        return res.status(400).json({ ok: false, error: 'Không thể nhập tiến độ cũ lúc này.' });
      }
      if (data && data.ok === false) {
        return res.status(200).json({
          ok: false,
          skipped: true,
          error: data.reason || 'Tài khoản đã có sẵn tiến độ trên đám mây, không ghi đè.'
        });
      }
      return res.status(200).json({ ok: true, result: data });
    }

    // 4. Action: Đồng bộ tiến độ học tập (mọi thao tác chịu kiểm soát RLS của user)
    if (payload.profile) {
      const p = payload.profile;
      const cleanName = p.name ? p.name.replace(/[<>"'`]/g, '').trim().slice(0, 60) : undefined;
      const updateCols = {};
      if (cleanName) updateCols.display_name = cleanName;
      if (p.avatar && ALLOWED_AVATARS.includes(p.avatar)) updateCols.avatar_url = p.avatar;
      if (p.activeWorld !== undefined) updateCols.current_hsk_level = p.activeWorld;
      if (p.hideOnLeaderboard !== undefined) updateCols.hide_on_leaderboard = p.hideOnLeaderboard;
      if (p.theme !== undefined) updateCols.theme = p.theme;
      if (p.dailyGoalMinutes !== undefined) updateCols.daily_goal_minutes = p.dailyGoalMinutes;

      if (Object.keys(updateCols).length > 0) {
        await supabase.from('profiles').update(updateCols).eq('id', uid);
      }
    }

    let updatedProgress = null;
    if (payload.rewardDelta && (payload.rewardDelta.xpDelta > 0 || payload.rewardDelta.coinsDelta > 0)) {
      const { data: progRow } = await supabase.rpc('rpc_record_study_reward', {
        p_xp_delta: payload.rewardDelta.xpDelta,
        p_coins_delta: payload.rewardDelta.coinsDelta,
        p_study_minutes: 1,
        p_words_learned: 0,
        p_words_reviewed: payload.rewardDelta.wordsReviewed
      });
      if (progRow) updatedProgress = progRow;
    }

    if (Array.isArray(payload.vocabBatch) && payload.vocabBatch.length > 0) {
      const nowIso = new Date().toISOString();
      const rows = payload.vocabBatch.map((b) => ({
        user_id: uid,
        word_id: b.word_id,
        status: b.streak >= 3 ? 'mastered' : 'learning',
        correct_count: b.streak,
        wrong_count: Math.max(0, b.reviews - b.streak),
        srs_streak: b.streak,
        srs_interval_days: b.streak >= 3 ? 7 : 1,
        last_reviewed_at: nowIso
      }));
      await supabase.from('vocab_progress').upsert(rows, { onConflict: 'user_id,word_id' });
    }

    if (Array.isArray(payload.customDecks) && payload.customDecks.length > 0) {
      const deckRows = payload.customDecks.map((d) => ({
        user_id: uid,
        client_deck_id: String(d.id).slice(0, 64),
        title: d.title.replace(/[<>"'`]/g, '').trim().slice(0, 120) || 'Bộ thẻ',
        words: d.words.map((w) => ({
          id: w.id,
          level: w.level,
          hanzi: w.hanzi.replace(/[<>"'`]/g, '').trim(),
          pinyin: w.pinyin.replace(/[<>"'`]/g, '').trim(),
          meaning: w.meaning.replace(/[<>"'`]/g, '').trim()
        }))
      }));
      await supabase.from('custom_decks').upsert(deckRows, { onConflict: 'user_id,client_deck_id' });
    }

    if (payload.latestExam) {
      const ex = payload.latestExam;
      await supabase.rpc('rpc_submit_exam_attempt', {
        p_hsk_level: ex.level,
        p_exam_code: ex.examId,
        p_exam_type: 'mock',
        p_skill_scores: ex.skillScores,
        p_total_score: ex.score,
        p_max_score: ex.maxScore,
        p_passed: ex.passed,
        p_duration_seconds: ex.durationSeconds,
        p_answers: ex.answers
      });
    }

    if (payload.inProgressExam && payload.inProgressExam.examId) {
      const draft = payload.inProgressExam;
      await supabase.from('exam_attempts').upsert(
        {
          user_id: uid,
          hsk_level: Math.min(9, Math.max(1, Number(draft.level || 1))),
          exam_code: String(draft.examId).slice(0, 80),
          exam_type: 'mock',
          max_score: 100,
          draft_state: draft,
          status: 'in_progress'
        },
        { onConflict: 'user_id,exam_code' }
      );
    }

    if (payload.contentReport) {
      await supabase.from('content_reports').insert({
        user_id: uid,
        target_ref: payload.contentReport.target,
        description: payload.contentReport.desc
      });
    }

    return res.status(200).json({ ok: true, progress: updatedProgress });
  } catch {
    return res.status(500).json({ ok: false, error: 'Lỗi đồng bộ dữ liệu đám mây. Vui lòng thử lại.' });
  }
}
