# Publicar a VRStore na Vercel com Supabase

A Vercel executa a aplicação Fastify em Node.js 24 com Fluid Compute. O Supabase fornece PostgreSQL. A autenticação e as regras de comércio permanecem no servidor da VRStore. O código fica em `wellkkkrsrs/VRStore`. A região configurada na Vercel é São Paulo (`gru1`); escolha São Paulo no Supabase quando criar um banco novo. [Fastify na Vercel](https://vercel.com/docs/frameworks/backend/fastify) · [Conexões PostgreSQL no Supabase](https://supabase.com/docs/guides/database/connecting-to-postgres).

## 1. Preparar o Supabase

1. Use um projeto Supabase dedicado à VRStore. Em um projeto vazio dedicado, a Data API pode ficar desativada. O schema `vrstore` deve ficar fora de **Exposed schemas**. [Controles da Data API](https://supabase.com/docs/guides/api/securing-your-api).
2. No painel do projeto, abra **Connect → Session pooler** e copie a string na porta `5432`. Use essa conexão administrativa apenas na sua máquina para criar o schema. Preencha a senha do banco no endereço. Se a senha contiver caracteres reservados em URL, codifique esses caracteres.
3. Copie `.env.supabase.example` para `.env.supabase.local` e coloque a URL em `MIGRATION_DATABASE_URL`. Gere um valor aleatório para `SUPABASE_RUNTIME_PASSWORD` e guarde-o em um gerenciador de senhas. Use `SUPABASE_DEMO_CATALOG=1` somente para preencher um banco de homologação com as ofertas de teste. Se o endpoint precisar de uma CA adicional, use o certificado apropriado no campo `DATABASE_CA_PEM`.

```sh
npm ci
npm run build
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
npm run supabase:setup
```

O comando aplica as migrações com checksum no schema privado `vrstore` e cria a conta `vrstore_app` com permissões de execução. Ele preserva a senha se o papel já existir. Nessa situação, use a senha atribuída anteriormente. O acesso administrativo fica fora da Vercel.

## 2. Conectar o projeto na Vercel

1. No [painel da Vercel](https://vercel.com/new), importe `wellkkkrsrs/VRStore`. Use a pasta raiz do repositório e Node.js 24. O arquivo `vercel.json` configura a função Node.js e o Fluid Compute. Autorize a integração apenas para este repositório.
2. Em **Settings → Environments → Production → Branch Tracking**, escolha a branch `codex/vrstore-platform` enquanto ela for a revisão que você quer servir. A branch `main` só deve ser escolhida depois de receber o código da loja. [Branches de produção na Vercel](https://vercel.com/docs/git#production-branch).
3. Em **Settings → Environment Variables**, configure os valores para Production. Se quiser previews, use um banco separado e configure os valores também para Preview. Deixe **Automatically expose System Environment Variables** habilitado. [Variáveis da Vercel](https://vercel.com/docs/environment-variables/system-environment-variables).

| Variável | Valor na primeira publicação |
| --- | --- |
| `DATABASE_URL` | URL do **Transaction pooler**, na porta `6543`. Troque `postgres.PROJECT_REF` por `vrstore_app.PROJECT_REF` e use a senha exclusiva deste papel. Mantenha o host mostrado pelo painel. Marque a variável como sensível. |
| `STOREFRONT_ONLY` | `1` para publicar catálogo e planos com cadastro, carrinho e checkout desativados. Use `0` somente depois de configurar a área de contas. |
| `PUBLIC_ORIGIN` | Origem pública exata com `https://`, caso queira fixar um domínio. Se omitida, a aplicação usa o domínio conhecido da Vercel para aquele ambiente. Use a origem canônica para compras e conta. |
| `DATABASE_CA_PEM` | CA opcional para substituir a CA padrão. A função já inclui a CA oficial do Supabase para seus endpoints PostgreSQL e verifica o certificado e o hostname. |

Na coluna de senha da URL, use o valor gerado para `vrstore_app`. O formato da URL é `postgresql://vrstore_app.PROJECT_REF:SENHA@HOST_DO_POOLER:6543/postgres`. Chaves `anon` e `service_role` não são usadas nesta implantação. [Supabase em funções serverless](https://supabase.com/docs/guides/database/connecting-to-postgres/serverless-drivers).

4. Faça o primeiro deploy ou escolha **Redeploy** após adicionar as variáveis. Abra a URL pública, confirme `/readyz` com `{"status":"ready"}`, confira `/` e `/catalogo` e verifique se os estilos carregaram. Em caso de erro, compare a branch e a região do deploy e consulte os logs da função. As ofertas aparecem após cadastro ou carga explícita de teste.

O plano Hobby da Vercel é para uso pessoal e não comercial. Confirme o plano adequado antes de destinar o endereço a uma operação comercial. [Planos da Vercel](https://vercel.com/pricing).

## 3. Habilitar conta e pagamentos de teste

Configure `DATA_KEY`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM`, `SMTP_USER` e `SMTP_PASSWORD` como variáveis do projeto. Use SMTP com TLS e um remetente autorizado. Para checkout em sandbox, configure `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` e um `CRON_SECRET` aleatório com pelo menos 32 caracteres. Registre o webhook público `/api/v1/webhooks/stripe` no Stripe sandbox e configure um job no Supabase Cron para chamar `GET /api/internal/maintenance` na origem canônica com `Authorization: Bearer <CRON_SECRET>` a cada minuto. Guarde o segredo do lado do Supabase Vault. O job substitui o timer dos containers e processa reconciliação e entrega de direitos. [Supabase Cron](https://supabase.com/docs/guides/cron/quickstart).

Valide primeiro em um banco de homologação. Rode as migrações 004 e 005 antes de apontar a função para esse schema. Configure as permissões do papel de execução com `npm run supabase:setup` no ambiente completo. Altere `STOREFRONT_ONLY` para `0` e publique novamente. Verifique cadastro, e-mail, compra sandbox, webhook e atualização do pedido. Com e-mail confirmado e autenticador ativo, execute `npm run supabase:grant-admin -- proprietario@example.com` com o mesmo `.env.supabase.local`. O comando só provisiona o primeiro Super Admin. Veja o [guia de administração](administracao.md).
