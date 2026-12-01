import { z } from 'zod';

export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_LENGTH = 72;

export const RESERVED_USERNAMES = new Set([
  'admin', 'administrator', 'root', 'support', 'system', 'panda', 'pandahsk',
  'moderator', 'mod', 'null', 'undefined', 'guest', 'khach', 'api', 'auth',
  'test', 'owner', 'staff', 'security', 'help', 'supabase', 'vercel'
]);

export const ALLOWED_AVATARS = ['🐼', '🐉', '🐯', '🦊', '🦁', '🐰', '🦅', '🦄'];

export const emailSchema = z
  .string({ error: 'Vui lòng nhập địa chỉ email.' })
  .trim()
  .toLowerCase()
  .min(5, 'Địa chỉ email không hợp lệ.')
  .max(254, 'Địa chỉ email quá dài.')
  .email('Địa chỉ email không đúng định dạng (VD: tenban@gmail.com).');

export const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^[a-z0-9_]{3,24}$/,
    'Tên đăng nhập dài 3–24 ký tự, chỉ gồm chữ thường không dấu (a-z), số (0-9) và gạch dưới (_).'
  )
  .refine(
    (u) => !RESERVED_USERNAMES.has(u),
    'Tên đăng nhập này được hệ thống giữ lại. Vui lòng chọn tên khác.'
  );

export const strongPasswordSchema = z
  .string({ error: 'Vui lòng nhập mật khẩu.' })
  .min(MIN_PASSWORD_LENGTH, `Mật khẩu cần tối thiểu ${MIN_PASSWORD_LENGTH} ký tự.`)
  .max(MAX_PASSWORD_LENGTH, `Mật khẩu tối đa ${MAX_PASSWORD_LENGTH} ký tự.`)
  .refine((p) => /[A-Za-z]/.test(p) && /\d/.test(p), {
    message: 'Mật khẩu cần bao gồm cả chữ cái và chữ số.'
  })
  .refine((p) => !/^(.)\1+$/.test(p), {
    message: 'Mật khẩu không được lặp lại cùng một ký tự.'
  });

export function passwordContainsIdentifier(password, email = '', username = '') {
  const lowPass = String(password || '').toLowerCase();
  const u = String(username || '').trim().toLowerCase();
  if (u.length >= 4 && lowPass.includes(u)) return true;
  const emailPrefix = String(email || '').split('@')[0].trim().toLowerCase();
  if (emailPrefix.length >= 4 && lowPass.includes(emailPrefix)) return true;
  return false;
}

export const registerSchema = z
  .object({
    action: z.literal('register'),
    email: emailSchema,
    password: strongPasswordSchema,
    username: z
      .union([usernameSchema, z.literal('')])
      .optional()
      .transform((v) => (v ? v : undefined)),
    displayName: z
      .string()
      .trim()
      .max(60, 'Tên hiển thị tối đa 60 ký tự.')
      .optional()
      .transform((v) => (v ? v.replace(/[<>"'`]/g, '').replace(/\s+/g, ' ').trim() : '')),
    avatar: z
      .string()
      .optional()
      .transform((v) => (ALLOWED_AVATARS.includes(v) ? v : '🐼')),
    captchaToken: z.string().max(4096).optional().default(''),
    website: z.string().max(200).optional().default('')
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.website) {
      ctx.addIssue({ code: 'custom', message: 'Yêu cầu không hợp lệ.', path: ['website'] });
    }
    if (passwordContainsIdentifier(data.password, data.email, data.username)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Mật khẩu không được chứa tên đăng nhập hoặc phần tên email của bạn.',
        path: ['password']
      });
    }
  });

export const loginSchema = z
  .object({
    action: z.literal('login'),
    identifier: z
      .string({ error: 'Vui lòng nhập email hoặc tên đăng nhập.' })
      .trim()
      .toLowerCase()
      .min(3, 'Email hoặc mật khẩu không đúng.')
      .max(254, 'Email hoặc mật khẩu không đúng.'),
    password: z
      .string({ error: 'Vui lòng nhập mật khẩu.' })
      .min(1, 'Vui lòng nhập mật khẩu.')
      .max(128, 'Email hoặc mật khẩu không đúng.'),
    captchaToken: z.string().max(4096).optional().default('')
  })
  .strict();

export const forgotPasswordSchema = z
  .object({
    action: z.literal('forgot-password'),
    email: emailSchema,
    captchaToken: z.string().max(4096).optional().default('')
  })
  .strict();

export const resetPasswordSchema = z
  .object({
    action: z.literal('reset-password'),
    newPassword: strongPasswordSchema
  })
  .strict();

export const changePasswordSchema = z
  .object({
    action: z.literal('change-password'),
    currentPassword: z.string().min(1, 'Vui lòng nhập mật khẩu hiện tại.').max(128),
    newPassword: strongPasswordSchema
  })
  .strict()
  .refine((d) => d.currentPassword !== d.newPassword, {
    message: 'Mật khẩu mới phải khác mật khẩu hiện tại.',
    path: ['newPassword']
  });

export const logoutSchema = z
  .object({
    action: z.enum(['logout', 'logout-all'])
  })
  .strict();

// Schema kiểm tra dữ liệu tiến độ cũ nhập từ localStorage (Mục 1.5)
export const legacyStateSchema = z.object({
  profile: z
    .object({
      name: z.string().max(80).optional(),
      avatar: z.string().max(16).optional(),
      xp: z.number().min(0).max(100000).optional().default(0),
      coins: z.number().min(0).max(50000).optional().default(0),
      streak: z.number().int().min(0).max(3650).optional().default(0),
      activeWorld: z.number().int().min(1).max(9).optional().default(1)
    })
    .passthrough()
    .optional()
    .default({}),
  srs: z
    .record(
      z.string().min(1).max(32),
      z
        .object({
          streak: z.number().int().min(0).max(100).optional().default(0),
          reviews: z.number().int().min(0).max(1000).optional().default(1),
          lastReview: z.string().nullable().optional()
        })
        .passthrough()
    )
    .optional()
    .default({}),
  customDecks: z
    .array(
      z
        .object({
          id: z.union([z.string(), z.number()]).optional(),
          title: z.string().min(1).max(120),
          words: z
            .array(
              z
                .object({
                  hanzi: z.string().min(1).max(32),
                  pinyin: z.string().max(80).optional().default(''),
                  meaning: z.string().max(200).optional().default('')
                })
                .passthrough()
            )
            .max(500)
            .optional()
            .default([])
        })
        .passthrough()
    )
    .max(30)
    .optional()
    .default([])
});

export const syncPayloadSchema = z.object({
  action: z.enum(['sync', 'import-legacy', 'export']),
  profile: z
    .object({
      name: z.string().trim().min(1).max(60).optional(),
      avatar: z.string().max(16).optional(),
      activeWorld: z.number().int().min(1).max(9).optional(),
      hideOnLeaderboard: z.boolean().optional(),
      theme: z.enum(['light', 'dark']).optional(),
      dailyGoalMinutes: z.number().int().min(5).max(480).optional()
    })
    .optional(),
  rewardDelta: z
    .object({
      xpDelta: z.number().int().min(0).max(150).optional().default(0),
      coinsDelta: z.number().int().min(0).max(60).optional().default(0),
      wordsReviewed: z.number().int().min(0).max(200).optional().default(0)
    })
    .optional(),
  vocabBatch: z
    .array(
      z.object({
        word_id: z.string().trim().min(1).max(32),
        streak: z.number().int().min(0).max(100),
        reviews: z.number().int().min(1).max(1000)
      })
    )
    .max(200)
    .optional(),
  customDecks: z
    .array(
      z.object({
        id: z.union([z.string(), z.number()]),
        title: z.string().trim().min(1).max(120),
        words: z
          .array(
            z.object({
              id: z.union([z.string(), z.number()]).optional(),
              level: z.number().int().min(1).max(9).optional().default(1),
              hanzi: z.string().trim().min(1).max(32),
              pinyin: z.string().max(80).optional().default(''),
              meaning: z.string().max(200).optional().default('')
            })
          )
          .max(500)
      })
    )
    .max(30)
    .optional(),
  latestExam: z
    .object({
      level: z.number().int().min(1).max(9),
      examId: z.string().min(1).max(80),
      skillScores: z.record(z.string(), z.any()).optional().default({}),
      score: z.number().min(0).max(300),
      maxScore: z.number().min(1).max(300),
      passed: z.boolean(),
      durationSeconds: z.number().int().min(0).max(14400).optional().default(600),
      answers: z.record(z.string(), z.any()).optional().default({})
    })
    .optional(),
  inProgressExam: z.record(z.string(), z.any()).nullable().optional(),
  contentReport: z
    .object({
      target: z.string().trim().min(1).max(160),
      desc: z.string().trim().min(1).max(2000)
    })
    .optional(),
  legacyState: legacyStateSchema.optional()
});

export function formatZodError(zodError, fallback = 'Dữ liệu gửi lên không hợp lệ.') {
  const first = zodError?.issues?.[0];
  return first?.message || fallback;
}
