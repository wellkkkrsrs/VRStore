import { z } from 'zod';

const inputs = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default('127.0.0.1'),
  PUBLIC_ORIGIN: z.url().default('http://localhost:3000'),
  TRUST_PROXY: z.enum(['0', '1']).default('0'),
  VERCEL: z.enum(['0', '1']).default('0'),
  STOREFRONT_ONLY: z.enum(['0', '1']).default('0'),
  DATABASE_URL: z.string().regex(/^postgres(?:ql)?:\/\//),
  DATABASE_CA_PEM: z.string().optional(),
  CRON_SECRET: z.string().min(32).max(256).optional(),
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
  if (values.VERCEL === '1' && !values.PUBLIC_ORIGIN) {
    const host = values.VERCEL_ENV === 'production'
      ? values.VERCEL_PROJECT_PRODUCTION_URL ?? values.VERCEL_URL
      : values.VERCEL_BRANCH_URL ?? values.VERCEL_URL;
    if (!host) throw new Error('Configure PUBLIC_ORIGIN ou exponha as variáveis de sistema da Vercel');
    values.PUBLIC_ORIGIN = `https://${host}`;
  }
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
  if ((config.NODE_ENV === 'production' || config.VERCEL === '1') && origin.protocol !== 'https:') throw new Error('Implantação exige origem HTTPS');
  if ((config.NODE_ENV === 'production' || config.VERCEL === '1') && config.STOREFRONT_ONLY !== '1' && (!config.DATA_KEY || !config.SMTP_USER || !config.SMTP_PASSWORD)) {
    throw new Error('Produção exige HTTPS, DATA_KEY e credenciais SMTP');
  }
  if (config.VERCEL === '1' && config.STOREFRONT_ONLY !== '1' && (config.STRIPE_SECRET_KEY || config.SAAS_EVENTS_URL) && !config.CRON_SECRET) {
    throw new Error('Configure CRON_SECRET para a reconciliação e entrega na Vercel');
  }
  return config;
}

export type Config = ReturnType<typeof configFrom>;
