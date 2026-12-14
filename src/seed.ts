import type { Database } from './db.js';
import { first, postgres } from './db.js';

const offers = [
  { slug: 'workspace-pro', name: 'Workspace Pro', category: 'assinaturas', description: 'Acesso mensal às ferramentas de organização de projetos e fluxos de trabalho do Workspace.', interval: 'month', amount: 7900 },
  { slug: 'studio-license', name: 'Studio License', category: 'licencas', description: 'Licença individual com pagamento único para usar o Studio nos seus projetos.', interval: 'once', amount: 14900 },
  { slug: 'sessao-de-implantacao', name: 'Sessão de implantação', category: 'servicos', description: 'Uma sessão remota para configurar seu espaço e organizar os primeiros fluxos de trabalho.', interval: 'once', amount: 24900 }
] as const;

export async function seedDevelopment(db: Database, schema: 'public' | 'vrstore' = 'public') {
  await db.transaction(async client => {
    if (schema === 'vrstore') await client.query('SET LOCAL search_path TO vrstore, pg_catalog');
    for (const offer of offers) {
      const row = await first<{ id: string }>(client, `INSERT INTO products(slug,name,category,description,entitlement_key,active)
        VALUES($1,$2,$3,$4,$1,true) ON CONFLICT(slug) DO NOTHING RETURNING id`, [offer.slug, offer.name, offer.category, offer.description]);
      if (!row) continue;
      await client.query("INSERT INTO product_prices(product_id,amount,currency,interval) VALUES($1,$2,'BRL',$3)", [row.id, offer.amount, offer.interval]);
      if (offer.interval === 'month') await client.query("INSERT INTO product_prices(product_id,amount,currency,interval) VALUES($1,79000,'BRL','year')", [row.id]);
    }
  });
}

if (import.meta.main) {
  if (process.env.NODE_ENV !== 'development') throw new Error('O catálogo de teste só pode ser carregado em development');
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL ausente');
  const db = postgres(process.env.DATABASE_URL);
  try {
    await seedDevelopment(db);
  } finally {
    await db.close();
  }
}
