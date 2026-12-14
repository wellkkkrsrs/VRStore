# Operação da VRStore

## Implantação e rollback

1. Crie um ambiente de staging com domínio e banco dedicados, TLS do PostgreSQL quando a conexão cruzar hosts e firewall que permita acesso ao banco somente pelo serviço autorizado e administração. Configure o domínio, a imagem imutável produzida da mesma revisão, o SMTP com TLS e as credenciais de sandbox em um gerenciador de segredos. Use `MIGRATION_DATABASE_URL` para o papel de migração com DDL e `DATABASE_URL` para o papel de execução com DML nas tabelas da aplicação e leitura da tabela de migrações. Remova atualização e exclusão de `audit_logs` do papel de execução. Restrinja as permissões do papel de backup à leitura necessária.
2. Execute `docker compose -f compose.deploy.yaml config -q` para verificar a configuração sem imprimir segredos, e `docker compose -f compose.deploy.yaml up -d` para implantar. A etapa final usa Node.js 24 Distroless, sem shell nem npm, e roda como usuário sem privilégios. O app é read-only e somente o Caddy publica portas. O app confia em um salto de proxy neste perfil. [Documentação da imagem Node.js Distroless](https://github.com/GoogleContainerTools/distroless/tree/main/nodejs).
3. Verifique `/healthz` e `/readyz`. Confirme e-mail, MFA, checkout sandbox e entrega para um destino SaaS de staging. Configure alertas para aumento de `5xx`, divergências financeiras, backlog de outbox, renovação de TLS, falhas de backup e pedidos pendentes sem referência de sessão.
4. Use deploys compatíveis com a revisão anterior da base. Valide migrações e exporte um backup antes de mudanças de schema. Para reverter código, configure `VRSTORE_IMAGE` com o digest anterior e recrie a aplicação. Preserve eventos financeiros recebidos após o backup. Uma restauração do banco requer janela de manutenção, reenvio de eventos e reconciliação antes da reabertura do checkout.

## Backups e restauração

As unidades `infra/vrstore-backup.service` e `.timer` podem ser instaladas em Linux com systemd. Crie o usuário `vrstore-backup`, instale o código em `/opt/vrstore`, reserve `/var/backups/vrstore` com permissões `0700` para a conta e proteja `/etc/vrstore/backup.env` com `0600`. Defina `BACKUP_DATABASE_URL` e `BACKUP_DIRECTORY=/var/backups/vrstore`. Defina retenção e cópia cifrada para armazenamento externo no ambiente alvo. Ative o timer com `systemctl enable --now vrstore-backup.timer` e monitore o resultado do serviço.

Para ensaiar uma restauração, crie um banco vazio isolado e use `pg_restore --exit-on-error --no-owner --no-privileges --dbname "$RESTORE_DATABASE_URL" arquivo.dump`. Valide migrações, contagens de pedidos, transições, outbox, permissões e o tempo medido. Para recuperação real, faça a troca de rotas somente após reconciliar eventos posteriores ao snapshot com Stripe e SaaS.

## Checklist de segurança

- [x] Schemas estritos, SQL parametrizado, escape no SSR, CSP e cabeçalhos de segurança.
- [x] Política para cookies de sessão, requisições de mesma origem, expiração, rotação, revogação e MFA administrativo.
- [x] Preço e descontos no servidor, snapshots de compra, webhook com assinatura e deduplicação transacional de direitos.
- [x] Auditoria das operações administrativas e financeiras, erros genéricos e correlação sem exposição de dados de pagamento.
- [ ] Configurar segregação e rotação de credenciais no ambiente alvo, retenção de auditoria e regras de egress.
- [ ] Revisar controles ASVS aplicáveis, restaurar backup em staging e auditar a operação independente.

## Prontidão e limites

- [ ] Validar transação Stripe sandbox ponta a ponta com credenciais do projeto e teste de entrega real no SaaS.
- [ ] Cadastrar ofertas, termos, política de devolução, operadores responsáveis e vínculo com identidade no SaaS.
- [ ] Ensaiar falhas de SMTP, Stripe, banco e SaaS, com métricas e alertas externos ativos. Medir latência e capacidade no ambiente real.
- [ ] Revisar retenção, solicitações de exclusão, rastreabilidade do tratamento e obrigações aplicáveis ao mercado atendido com responsáveis legais. A aplicação registra a solicitação de exclusão; o operador executa sua análise.
- [ ] Verificar o perfil Docker, relatório de imagem e permissões efetivas no PostgreSQL, incluindo o papel de backup.
- [ ] Definir política de upgrade/downgrade e recuperação operacional de fatores TOTP. Validar disputas e reembolsos recorrentes com eventos reais de sandbox e definir a reconciliação de elementos sem referência recuperável no provedor.

O reconciliador recupera sessões pendentes com referência registrada e também está disponível na administração de pedidos. Sessão ausente por interrupção entre criação no Stripe e gravação local pode ser recuperada por nova tentativa com a chave do pedido ou pelo webhook. Divergências de valores, faturas com pagamentos repartidos e falhas prolongadas dependem de investigação operacional. Alertas externos e adequação regulatória exigem validação no ambiente de implantação.
