import { z } from 'zod';

const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default('0.0.0.0'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DB_PATH: z.string().min(1).default('./data/peekbit.db'),
  STORAGE_DIR: z.string().min(1).default('./storage'),
  JWT_SECRET: z.string().min(16).default('dev-peekbit-cloud-secret-change-in-prod'),
  CORS_ORIGINS: z
    .string()
    .default('https://peekbit.aoangen.top,http://localhost:5173'),
  BOOTSTRAP_ADMIN_USERNAME: z.string().min(2).max(32).optional(),
  BOOTSTRAP_ADMIN_PASSWORD: z.string().min(6).max(128).optional(),
});

export type AppEnv = z.infer<typeof EnvSchema>;

export function loadEnv(raw: NodeJS.ProcessEnv = process.env): AppEnv {
  const parsed = EnvSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`环境变量配置无效: ${parsed.error.message}`);
  }
  return parsed.data;
}
