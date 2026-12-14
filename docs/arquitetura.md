# Arquitetura da VRStore

A VRStore vende produtos digitais, licenças, serviços e assinaturas. O servidor monta cada oferta, registra os termos da compra e libera um direito de acesso depois da confirmação autenticada do pagamento. O navegador apresenta preços e estados recebidos da API.

## Suposições e decisões

- A primeira operação atende uma única organização, em português do Brasil e BRL. Cada cliente possui uma conta própria. A segregação entre contas é obrigatória. Suporte a organizações SaaS depende do modelo de identidade desse produto.
- O catálogo comercial inicia vazio. Os dados de validação são instalados explicitamente em um banco de desenvolvimento. Nomes, preços, política comercial e mapeamento para os recursos do SaaS serão cadastrados pelo operador.
- Stripe Checkout hospedado é a escolha reversível para sandbox. A implantação com credenciais de produção, a política de reembolso e as regras fiscais dependem de aprovação. As credenciais de sandbox ficam nas variáveis do ambiente.
- Fastify e TypeScript sustentam um monólito modular. A interface SSR usa HTML, CSS e JavaScript progressivo no mesmo domínio, reduzindo dependências, tráfego e complexidade de sessão. O PostgreSQL guarda preços, pedidos, transições e auditoria com constraints e transações. `pg` permite consultas parametrizadas e migrações SQL explícitas. Zod valida formatos na borda. Caddy termina TLS e encaminha ao servidor local. Docker Compose reproduz o ambiente. Redis e serviços independentes podem ser introduzidos conforme medições indiquem necessidade.
- O SaaS recebe mudanças através de uma outbox persistente. O adaptador usa um destino HTTPS de configuração confiável, autenticação entre serviços e IDs idempotentes. A aplicação do SaaS deve confirmar que processou cada evento e registrar o ID na mesma transação da alteração que produziu.

## Componentes e fronteiras de confiança

```mermaid
flowchart LR
  Browser[Navegador não confiável] -->|HTTPS| Edge[Caddy]
  Edge --> App[Fastify SSR e API v1]
  App --> Identity[Identidade e controle de acesso]
  App --> Commerce[Catálogo, carrinho e pedidos]
  App --> Payment[Checkout e eventos financeiros]
  Identity --> DB[(PostgreSQL privado)]
  Commerce --> DB
  Payment --> DB
  Identity --> SMTP[Provedor de e-mail]
  Payment -->|API autenticada| Stripe[Stripe]
  Stripe -->|Webhook assinado| Edge
  DB --> Worker[Outbox e reconciliação]
  Worker -->|HTTPS autenticado| SaaS[SaaS]
  Browser -->|Redirecionamento| Stripe
```

```mermaid
sequenceDiagram
  participant C as Cliente
  participant V as VRStore
  participant D as PostgreSQL
  participant S as Stripe
  participant A as SaaS
  C->>V: Itens, cupom e chave de idempotência
  V->>D: Validar conta, preços e oferta; gravar snapshot pendente
  V->>S: Criar sessão usando a referência do pedido
  S-->>V: URL de Checkout
  V-->>C: Encaminhar ao Checkout
  S->>V: Entregar evento assinado
  V->>S: Consultar estado financeiro atual
  V->>D: Validar referências e total; aplicar transição e gravar outbox
  C->>V: Consultar pedido autenticado
  V-->>C: Estado registrado no banco
  V->>A: Entregar evento idempotente de direitos
```

## Modelo de dados

```mermaid
erDiagram
  users ||--o{ sessions : abre
  users ||--o{ user_roles : possui
  roles ||--o{ user_roles : concede
  roles ||--o{ role_permissions : agrupa
  permissions ||--o{ role_permissions : autoriza
  categories ||--o{ products : classifica
  products ||--o{ product_prices : publica
  users ||--o{ cart_items : seleciona
  product_prices ||--o{ cart_items : referencia
  users ||--o{ orders : compra
  orders ||--|{ order_items : preserva
  product_prices ||--o{ order_items : origina
  coupons ||--o{ coupon_redemptions : reserva
  orders ||--o| coupon_redemptions : aplica
  orders ||--o{ idempotency_keys : associa
  orders ||--o{ payments : recebe
  orders ||--o| subscriptions : vincula
  payments ||--o{ refunds : registra
  order_items ||--o{ entitlements : concede
  entitlements ||--o{ outbox_events : publica
```

O carrinho é representado pelos itens por conta. Planos são produtos vinculados a preços recorrentes. As licenças são direitos associados a itens e assentos. Reservas de cupom, snapshots e chaves de idempotência são gravados na transação que cria o pedido. IDs únicos e locks por usuário, cupom e pedido controlam concorrência. A condição de cada venda é preservada em `order_items` e `orders`. Leia as constraints, chaves e políticas de exclusão nas [migrações](../db/001_initial.sql).

## Metas iniciais a medir

Catálogo p95 de 250 ms e API autenticada p95 de 400 ms na mesma região, excluído o tempo de serviços externos. Disponibilidade mensal de 99,9% é a meta inicial. Exercitar 50 clientes concorrentes, medir impacto nas rotas e na fila e testar restauração com RPO de 24 h e RTO de 4 h. Registrar valores medidos no ambiente de staging.

## Referências de verificação

- Foram usadas as edições OWASP Top 10 2025, API Security Top 10 2023 e ASVS 5.0.0. O objetivo interno é o ASVS Nível 2. A avaliação formal permanece em aberto. [OWASP Top 10](https://owasp.org/Top10/), [API Security Top 10](https://owasp.org/API-Security/editions/2023/en/0x11-t10/), [ASVS](https://asvs.owasp.org/).
- [WCAG 2.2](https://www.w3.org/TR/WCAG22/) orienta o objetivo AA.
