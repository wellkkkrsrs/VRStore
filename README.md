# VRStore

Loja de produtos digitais e assinaturas para um SaaS. A aplicação reúne vitrine, autenticação, catálogo, carrinho, pedidos, checkout hospedado Stripe em modo sandbox, área do cliente e administração. Preços, permissões e direitos são calculados no servidor.

## Desenvolvimento

Requer Docker com Compose. No Windows, copie `.env.example` com `Copy-Item .env.example .env`. Em outros sistemas, use `cp .env.example .env`. Depois execute:

```sh
docker compose up --build -d
docker compose exec app node dist/seed.js
```

Abra [a loja local](http://localhost:3000) e [o Mailpit](http://localhost:8025). O PostgreSQL e o SMTP ficam na rede interna do Compose. A carga explícita adiciona três ofertas de desenvolvimento. A base sem carga permanece com catálogo comercial vazio.

Cadastre uma conta, abra a mensagem de verificação no Mailpit e confirme o e-mail. Para operar o catálogo, atribua um papel à conta verificada, gere `DATA_KEY` conforme `.env.example` e ative TOTP em **Minha conta → Segurança**.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
docker compose exec app node dist/grant-admin.js proprietario@example.test
```

Cadastre a conta proprietária, confirme o e-mail e ative o autenticador antes de executar o comando. Ele provisiona um único `SUPER_ADMIN`. Gerencie as demais promoções no painel. Alterações de papel revogam as sessões da conta. Consulte a matriz de permissões e os requisitos de implantação no [guia de administração](docs/administracao.md).

Com Node.js 24 e PostgreSQL próprios, preencha `.env`, execute `npm ci`, `npm run build`, `npm run migrate` e `npm start`. A tabela de migrações verifica checksums e usa lock transacional. A aplicação recusa inicialização se a tabela estiver inacessível.

## Pagamento sandbox e direitos

Use apenas chaves `sk_test_` ou `rk_test_` e configure `STRIPE_WEBHOOK_SECRET` no ambiente. Registre `/api/v1/webhooks/stripe` no Stripe sandbox ou encaminhe eventos com a Stripe CLI:

```sh
stripe listen --forward-to localhost:3000/api/v1/webhooks/stripe
```

Configure o segredo mostrado pela CLI e recrie a aplicação. Use as formas de pagamento de teste da Stripe. O retorno do Checkout abre os detalhes do pedido. Webhooks ou a reconciliação autenticada consultam o provedor, validam total, moeda e referência e registram o estado. O carrinho fica disponível quando faltam credenciais. As rotas de pagamento rejeitam transações reais por configuração. [Guia de fulfillment do Stripe](https://docs.stripe.com/checkout/fulfillment).

Eventos cadastrados: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.updated`, `customer.subscription.deleted`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`, `refund.created`, `refund.updated` e `refund.failed`. Configure o webhook para o mesmo formato de eventos API usado pelo SDK (`Stripe.API_VERSION`).

Em ofertas de pagamento único, os cupons aceitam um uso por conta e limite global. A loja valida e reserva o cupom durante a criação do pedido. A janela do checkout dura até 23 horas e a confirmação é transacional. Assinaturas usam uma oferta por checkout, sem cupom. Reembolsos administrativos nesta versão são integrais e para pedidos de pagamento único. Licenças aparecem como referências de direitos ativos ou revogados na conta.

Para integrar o SaaS, configure a URL HTTPS fixa `SAAS_EVENTS_URL` e uma chave de pelo menos 32 caracteres em `SAAS_EVENTS_KEY`. O corpo inclui `eventId`, `sequence`, `entitlementId`, `accountId`, `orderId`, `key`, `seat`, `status` e `validUntil`. O receptor verifica `VRStore-Signature: sha256=<hex>` com HMAC SHA-256 sobre `VRStore-Timestamp + "." + corpo bruto`, usa tolerância de 5 minutos e deduplica `Idempotency-Key` de forma transacional antes de responder 2xx. A ordem é garantida por direito e eventos falhos são reprogramados. O SaaS deve validar `validUntil` quando informado e só estender o acesso após receber uma renovação. Configure o vínculo entre `accountId` e conta SaaS antes de ativar a entrega comercial.

## Verificação e operação

```sh
npm ci
npm test
npx playwright install chromium
npm run test:e2e
```

Em Windows, o teste de navegador usa o Microsoft Edge instalado. A CI usa Chromium. A suíte usa PostgreSQL incorporado quando `TEST_DATABASE_URL` está ausente e PostgreSQL em serviço na CI. A URL opcional deve apontar para um banco isolado com nome terminado em `_test`.

- [Arquitetura, diagramas e decisões](docs/arquitetura.md)
- [Modelo de ameaças](docs/ameacas.md)
- [Direção visual e estados](docs/direcao-visual.md)
- [OpenAPI](docs/openapi.json)
- [Verificação executada](docs/verificacao.md)
- [Infraestrutura, segurança e prontidão](docs/operacao.md)
- [Publicação na Vercel com Supabase](docs/vercel-supabase.md)

```text
db/                         migrações PostgreSQL versionadas
docs/                       arquitetura, ameaças, operação, interface e API
infra/                      Caddy, backup e unidades systemd
public/                     estilo e interações da interface
src/                        módulos de identidade, comércio, pagamento, administração e entrega
test/                       integração e navegador
.github/workflows/          CI com verificação de dependências e imagem
```
