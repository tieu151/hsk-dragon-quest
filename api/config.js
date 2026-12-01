import { getSupabaseEnv } from '../lib/supabase-server.js';

export default function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  if (req.method !== 'GET') {
    return res.status(405).json({ ok: false, error: 'Phương thức không được phép.' });
  }

  const env = getSupabaseEnv();
  const missing = [];
  if (!env.url) missing.push('SUPABASE_URL');
  if (!env.anonKey) missing.push('SUPABASE_ANON_KEY');

  const googleOAuthEnabled =
    env.configured && String(process.env.ENABLE_GOOGLE_OAUTH || 'true').toLowerCase() !== 'false';

  return res.status(200).json({
    ok: true,
    authReady: env.configured,
    turnstileSiteKey: env.turnstileSiteKey || '',
    googleOAuthEnabled,
    missing
  });
}
