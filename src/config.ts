import { z } from 'zod';

const inputs = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default('127.0.0.1'),
  PUBLIC_ORIGIN: z.url().default('http://localhost:3000'),
  TRUST_PROXY: z.enum(['0', '1']).default('0'),
  DATABASE_URL: z.string().regex(/^postgres(?:ql)?:\/\//),
  SMTP_HOST: z.string().min(1).default('127.0.0.1'),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
  SMTP_FROM: z.email().default('vrstore@example.test'),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  STRIPE_SECRET_KEY: z.string().regex(/^(?:sk|rk)_test_/).optional(),
  STRIPE_WEBHOOK_SECRET: z.string().regex(/^whsec_/).optional(),
  DATA_KEY: z.string().regex(/^[a-f\d]{64}$/i).optional(),
  SAAS_EVENTS_URL: z.url({ protocol: /^https$/ }).optional(),
  SAAS_EVENTS_KEY: z.string().min(32).optional()
});

export function configFrom(environment: NodeJS.ProcessEnv) {
  const values = Object.fromEntries(Object.entries(environment).filter(([, value]) => value));
  const result = inputs.safeParse(values);
  if (!result.success) throw new Error(`Configuração inválida em ${result.error.issues.map(issue => issue.path.join('.')).join(', ')}`);
  const config = result.data;
  const origin = new URL(config.PUBLIC_ORIGIN);
  if (origin.origin !== config.PUBLIC_ORIGIN || !['http:', 'https:'].includes(origin.protocol)) throw new Error('PUBLIC_ORIGIN deve conter apenas a origem HTTP(S)');
  if (origin.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)) throw new Error('HTTP permitido somente no loopback');
  if (Boolean(config.STRIPE_SECRET_KEY) !== Boolean(config.STRIPE_WEBHOOK_SECRET)) throw new Error('Configure as duas credenciais do Stripe sandbox');
  if (Boolean(config.SAAS_EVENTS_URL) !== Boolean(config.SAAS_EVENTS_KEY)) throw new Error('Configure o destino e a chave do SaaS juntos');
  if (config.SAAS_EVENTS_URL) {
    const target = new URL(config.SAAS_EVENTS_URL);
    if (target.username || target.password || target.search || target.hash) throw new Error('Destino SaaS inválido');
  }
  if (config.NODE_ENV === 'production' && (!config.DATA_KEY || !config.SMTP_USER || !config.SMTP_PASSWORD || origin.protocol !== 'https:')) {
    throw new Error('Produção exige HTTPS, DATA_KEY e credenciais SMTP');
  }
  return config;
}

export type Config = ReturnType<typeof configFrom>;
