# Verificação executada

| Verificação | Ambiente e cobertura |
| --- | --- |
| Compilação TypeScript e testes de integração | Node.js no Windows e PostgreSQL incorporado. Contratos OpenAPI, rotação de sessão, autorização e MFA administrativo, preço autoritativo, idempotência, recuperação do provedor, disputa simultânea pela última reserva de cupom, assinatura dos webhooks, duplicação, ordem de eventos e validade de assinaturas. O Stripe foi exercitado por um adaptador de teste e pelo verificador de assinaturas do SDK. |
| 4 testes no navegador | Edge por Playwright em 390×844 e 1440×900. Catálogo, teclado, largura, títulos longos, restrição de acesso, carregamento de formulário, falha e sucesso de autenticação, pedido com pagamento pendente e edição e limpeza do carrinho. axe sem violações nas telas verificadas. |
| Auditoria de dependências | `npm audit --audit-level=high` reportou zero vulnerabilidades após a atualização da biblioteca de e-mail. |

As capturas locais do catálogo usam ofertas de desenvolvimento. O ambiente não forneceu credenciais do Stripe sandbox, destino SaaS ou Docker para validar cobrança externa, entrega, imagem e implantação. O perfil CI exercita as migrações com PostgreSQL em serviço e prepara a verificação da imagem. Pontos de revisão de produção estão em [Operação](operacao.md).
