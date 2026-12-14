# Autenticação e administração da VRStore

O servidor mantém sessões revogáveis e resolve o papel e as permissões no PostgreSQL. O cookie HttpOnly guarda um identificador aleatório. O banco guarda apenas seu hash. As sessões expiram após 30 minutos de inatividade ou 12 horas desde a emissão. As operações administrativas exigem e-mail verificado e MFA. Escritas administrativas exigem uma confirmação de identidade de até dez minutos.

## Permissões

| Ação | CUSTOMER | ADMIN | SUPER_ADMIN |
| --- | --- | --- | --- |
| Conta, pedidos, sessões, licenças e assinaturas próprios | Sim | Sim | Sim |
| Produtos, categorias, imagens, preços, estoque e descontos | — | Conforme política operacional | Sim |
| Consultar pedidos e indicadores operacionais | — | Conforme política operacional | Sim |
| Indicadores financeiros, reembolsos e reconciliação | — | — | Sim |
| Contas, funções, suspensões e revogação administrativa | — | — | Sim |
| Auditoria, eventos de segurança e política operacional | — | — | Sim |

Toda conta pública recebe `CUSTOMER`. Para criar uma conta administrativa, a pessoa se cadastra, confirma o e-mail e ativa o TOTP. Um Super Admin promove essa conta no painel. Rebaixar para `CUSTOMER` remove seus privilégios administrativos. O painel preserva pelo menos um Super Admin ativo. O serviço serializa as promoções e suspensões concorrentes, verifica a autorização novamente dentro da transação e encerra as sessões da conta afetada. A política configurável do ADMIN abrange apenas catálogo, descontos e consulta a pedidos.

Na migração 004, o antigo papel `admin` vira `ADMIN`. Contas que tinham somente um dos papéis granulares anteriores migram para `CUSTOMER` para evitar ampliação automática de acesso. As sessões associadas aos papéis antigos são revogadas. Revise os operadores após o bootstrap.

## Primeiro Super Admin

1. Aplique as migrações com `npm run migrate` no ambiente local ou `npm run supabase:setup` no ambiente Supabase dedicado. Use o papel proprietário do schema para migrar.
2. Execute a aplicação com `STOREFRONT_ONLY=0`, SMTP funcional e `DATA_KEY`. Cadastre a conta proprietária pela aplicação. Confirme o e-mail. Em **Minha conta → Segurança**, registre e confirme o autenticador.
3. No servidor, execute `npm run admin:bootstrap -- proprietario@exemplo.com`. Com a configuração local de Supabase, execute `npm run supabase:grant-admin -- proprietario@exemplo.com`. Use `MIGRATION_DATABASE_URL` e `MIGRATION_SCHEMA=vrstore` quando o schema for privado.
4. Entre novamente com a senha e o TOTP. A sessão administrativa pode abrir `/admin`. O comando rejeita seu uso depois que já existe um Super Admin.

## Ambiente

| Variável | Uso |
| --- | --- |
| `DATABASE_URL` | PostgreSQL com papel de execução. No Supabase, use Transaction pooler e TLS verificado. |
| `MIGRATION_DATABASE_URL`, `MIGRATION_SCHEMA` | Conexão administrativa fora do runtime para migração e bootstrap. |
| `SUPABASE_RUNTIME_PASSWORD` | Criação do papel de execução no comando de setup. |
| `STOREFRONT_ONLY` | O valor `0` habilita autenticação, conta e administração. |
| `PUBLIC_ORIGIN` | Origem HTTPS canônica, usada pelas validações de origem e pelos links de e-mail. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM`, `SMTP_USER`, `SMTP_PASSWORD` | Entrega de verificação e recuperação. Em produção, a conexão SMTP requer TLS. |
| `DATA_KEY` | Chave de 32 bytes, representada por 64 caracteres hexadecimais, para cifrar fatores TOTP. Guarde em um gerenciador de segredos. |
| `CRON_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Agendamento autenticado e integração Stripe sandbox para compras, reconciliação e expiração. |

## Dados e API

A migração 004 estende usuários e sessões e adiciona eventos, política operacional e campos de auditoria. A 005 acrescenta metadados de produtos, categorias, imagens, preços promocionais, histórico de preços, movimentações e reservas. Os comprovantes e itens dos pedidos mantêm seu preço original. Verificação e recuperação usam a tabela existente `account_tokens` com propósito e consumo único. Os fatores MFA ficam em `mfa_factors`.

As rotas HTTP completas, parâmetros, payloads e requisitos de autorização estão no [OpenAPI](openapi.json). As APIs principais ficam em `/api/v1/auth`, `/api/v1/products`, `/api/v1/categories` e `/api/v1/admin`. As imagens são normalizadas para WebP e servidas em `/media/:id` conforme a visibilidade do produto.

## Operação e limites

- Use um Supabase separado para homologação e execute o fluxo completo de SMTP, TOTP e Stripe sandbox antes de publicar o modo completo. O banco público de vitrine deve usar apenas os grants de catálogo, mídia e controle de taxa enquanto estiver em modo vitrine.
- Configure o job de manutenção em implantações sem processo residente. A reserva abate o saldo durante o checkout, é consumida no pagamento e liberada com expiração confirmada ou abandono sem tentativa externa. Uma tentativa externa de resultado desconhecido fica reservada até a reconciliação. Investigue entradas antigas com `checkout_attempted_at` preenchido e `provider_session` ausente para evitar liberar mercadoria já paga.
- A recuperação por e-mail troca a senha e encerra as sessões, mas o TOTP continua obrigatório. Preserve a chave de dados e planeje a recuperação dos autenticadores da equipe. Esta versão usa TOTP e Stripe sandbox.
- O papel do runtime pode inserir auditoria e históricos. Preserve as permissões que impedem alterações ou exclusões desses registros. Proteção contra remoção por um proprietário do banco depende de retenção e backups da infraestrutura.

Execute `npm test` para os cenários de API e `npm run test:e2e` para navegação. A CI usa PostgreSQL para testar a concorrência real. Use `TEST_DATABASE_URL` apontando para um banco descartável terminado em `_test` para repetir esses testes fora da CI.
