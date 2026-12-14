# Direção visual da VRStore

A interface atende pessoas escolhendo produtos digitais, clientes consultando pedidos e operadores mantendo o catálogo. A vitrine é editorial, técnica e sóbria, com fundo grafite, superfície clara para o fluxo transacional e acento verde-lima escuro ou claro conforme o contraste. O motivo gráfico da marca aparece na abertura e a parte administrativa conserva as mesmas proporções com maior densidade. As referências locais são o briefing e as próprias formas comerciais do produto.

| Superfície e tarefa | Ação prioritária | Hierarquia verificável |
| --- | --- | --- |
| Vitrine e catálogo · escolher uma oferta | Ver produto ou comparar planos | A abertura mostra o tipo de produto e a navegação. Filtros e produtos aparecem no início da página. Título, modelo de cobrança e preço ocupam a mesma posição em cada oferta. |
| Carrinho e checkout · revisar a compra | Continuar para o pagamento | Itens e valores calculados pelo servidor aparecem antes da ação. Mensagens de sessão e pagamento retomam o pedido associado. |
| Conta · consultar a próxima ação | Ver pedido, licença ou assinatura | Estado e referência aparecem antes dos detalhes. |
| Administração · operar sobre registros | Encontrar o recurso | Menu persistente, rótulos específicos e ações sensíveis contextualizadas. |

Alvos de inspeção: `390x844` e `1440x900`. Validar navegação por teclado, foco visível, contraste, rótulos, movimento reduzido, texto longo, ausência de rolagem horizontal e tamanho dos alvos de toque.

| Estado | Gatilho | Feedback | Próxima ação |
| --- | --- | --- | --- |
| Carregamento | Checkout ou envio de formulário | Estado ocupado, rótulo de progresso e estrutura preservada | Aguardar ou voltar pela navegação. |
| Vazio | Catálogo, filtro, carrinho ou histórico sem registros | Mensagem específica | Limpar filtro, explorar catálogo ou manter a sessão. |
| Erro | Falha de conexão ou formulário rejeitado | Alerta com informação recuperável | Repetir o envio ou revisar o campo. |
| Parcial | Checkout disponível em provedor ou confirmação em processamento | Valores e estados conhecidos continuam visíveis | Consultar o mesmo pedido. |
| Sucesso | Conta, carrinho ou compra confirmada | Confirmação específica e próxima ação | Continuar à compra ou consultar os direitos. |
| Permissão | Sessão vencida ou acesso negado | Entrada para autenticação ou retorno à área permitida | Entrar novamente ou voltar. |
