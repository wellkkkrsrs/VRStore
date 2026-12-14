import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from './db.js';
import { first } from './db.js';
import { catalog, catalogFilter, cart, product, publicCategories } from './catalog.js';
import { administrativeMetrics, adminSections, sectionSchema } from './admin.js';
import { listProducts, productSearch } from './admin-catalog.js';
import { usersProjection } from './admin-accounts.js';
import { adminDashboard, adminShell, bulkProducts, categoryEditor, productEditor, productFilters, productOperations, settingsEditor, userEditor } from './admin-views.js';
import { activeSession } from './session-policy.js';
import { ownedEntitlements, ownedOrder, ownedOrders, ownedSubscriptions } from './orders.js';
import { Problem, requireAccount, requirePermission, schema, slug, uuid } from './http.js';
import { accountNav, actionForm, cartView, catalogView, checkoutView, currency, date, empty, field, html, layout, pageTitle, plansView, productView, statuses, table } from './views.js';

function page(reply: FastifyReply, request: FastifyRequest, title: string, content: string) {
  return reply.type('text/html; charset=utf-8').send(layout(request, title, content));
}

const email = field('E-mail', 'email', 'email', 'required maxlength="254" autocomplete="email"');
const currentPassword = field('Senha', 'password', 'password', 'required maxlength="128" autocomplete="current-password"');
const newPassword = field('Senha (mínimo de 12 caracteres)', 'password', 'password', 'required minlength="12" maxlength="128" autocomplete="new-password"');
const otp = field('Código do autenticador', 'code', 'text', 'maxlength="6" pattern="[0-9]{6}" inputmode="numeric" autocomplete="one-time-code" data-optional');
const confirm = (label: string) => `<label class="confirm"><input name="confirm" type="checkbox" data-type="boolean" required> ${html(label)}</label>`;

function accountSection(request: FastifyRequest, title: string, content: string) {
  return `<section class="frame section">${accountNav(Boolean(request.identity?.permissions.length))}${pageTitle('Minha conta', title)}${content}</section>`;
}

function authSection(title: string, description: string, body: string, links = '') {
  return `<section class="frame section narrow auth">${pageTitle('Minha conta', title, description)}<div class="form-panel">${body}${links ? `<nav class="form-links" aria-label="Opções da conta">${links}</nav>` : ''}</div></section>`;
}

function adminForm(section: keyof typeof adminSections) {
  if (section === 'precos') return actionForm('/api/v1/admin/prices', `${field('ID do produto', 'productId', 'text', 'required maxlength="36"')}${field('Valor em centavos', 'amount', 'number', 'required min="100" max="10000000" data-type="number"')}
    <label class="field"><span>Ciclo</span><select name="interval"><option value="once">Pagamento único</option><option value="month">Mensal</option><option value="year">Anual</option></select></label>${confirm('Confirmo a substituição do preço atual neste ciclo.')}`, 'Publicar preço', { next: '/admin/precos' });
  if (section === 'cupons') return actionForm('/api/v1/admin/coupons', `${field('Código do cupom', 'code', 'text', 'required maxlength="32"')}${field('Desconto (%)', 'percent', 'number', 'required min="1" max="90" data-type="number"')}
    ${field('Máximo de utilizações', 'maxUses', 'number', 'required min="1" max="100000" data-type="number"')}${field('Validade', 'expiresAt', 'datetime-local', 'required data-type="date"')}
    <label class="confirm"><input type="checkbox" name="active" data-type="boolean" checked> Cupom ativo</label>`, 'Salvar cupom', { method: 'PUT', next: '/admin/cupons' });
  if (section === 'pedidos') return actionForm('/api/v1/admin/orders/{id}/reconcile', `${field('ID do pedido', 'id', 'text', 'required maxlength="36" data-path')}${confirm('Confirmo a consulta e aplicação do estado informado pelo provedor.')}`, 'Reconciliar pedido');
  if (section === 'reembolsos') return actionForm('/api/v1/admin/orders/{id}/refund', `${field('ID do pedido', 'id', 'text', 'required maxlength="36" data-path')}${confirm('Confirmo a solicitação de reembolso integral.')}`, 'Solicitar reembolso');
  return '';
}

const columns: Record<string, string> = { id: 'Referência', order_id: 'Pedido', name: 'Nome', slug: 'Identificador', category: 'Categoria', email: 'E-mail', active: 'Ativo', interval: 'Ciclo', amount: 'Valor', total: 'Total', status: 'Estado', mode: 'Tipo', currency: 'Moeda', created_at: 'Data', updated_at: 'Atualização', verified_at: 'Verificado em', deletion_requested_at: 'Exclusão solicitada em', cancel_at_period_end: 'Cancela no fim do ciclo', period_ends_at: 'Fim do ciclo', seat: 'Acesso', code: 'Cupom', percent: 'Desconto (%)', max_uses: 'Limite', expires_at: 'Validade', action: 'Ação', actor_id: 'Operador', resource_id: 'Recurso', correlation_id: 'Correlação' };

export function pages(app: FastifyInstance, db: Database, paymentEnabled: boolean, storefrontOnly = false) {
  for (const path of ['/', '/catalogo']) {
    app.get(path, async (request, reply) => {
      const filter = schema(catalogFilter, request.query);
      const data = await catalog(db, filter);
      return page(reply, request, path === '/' ? 'Loja de produtos digitais' : 'Catálogo', catalogView(data, filter, path === '/', await publicCategories(db)));
    });
  }
  app.get('/produto/:slug', async (request, reply) => {
    const offer = await product(db, schema(z.strictObject({ slug }), request.params).slug);
    return page(reply, request, offer.name, productView(offer, Boolean(request.identity), storefrontOnly));
  });
  app.get('/planos', async (request, reply) => page(reply, request, 'Planos', plansView((await catalog(db, { page: 1 }, true)).items)));
  app.get('/privacidade', (request, reply) => page(reply, request, 'Privacidade', `<section class="frame section narrow">${pageTitle('Privacidade', 'Seus dados na VRStore')}
    <p>A conta usa seu e-mail e os registros de sessão para autenticação. Seus pedidos e direitos ficam vinculados à conta. O Stripe recebe os dados de pagamento no checkout hospedado.</p><p>Você pode exportar dados e solicitar exclusão na área de segurança. A solicitação será analisada pelo operador, considerando a retenção aplicável aos registros financeiros.</p>${storefrontOnly ? '' : '<a href="/conta/seguranca" class="button primary">Gerenciar meus dados</a>'}</section>`));
  if (storefrontOnly) return;
  app.get('/carrinho', async (request, reply) => {
    const identity = request.identity;
    if (!identity) return page(reply, request, 'Carrinho', `<section class="frame section narrow">${pageTitle('Sua compra', 'Carrinho')}${empty('Entre para acessar seu carrinho', 'Os itens adicionados ficam disponíveis na sua conta.', '/entrar', 'Entrar')}</section>`);
    requireAccount(request);
    return page(reply, request, 'Carrinho', cartView(await cart(db, identity.userId), paymentEnabled));
  });
  app.get('/checkout', async (request, reply) => page(reply, request, 'Revisar pagamento', checkoutView(await cart(db, requireAccount(request).userId), paymentEnabled)));
  app.get('/entrar', (request, reply) => page(reply, request, 'Entrar', authSection('Entre na sua conta', 'Acesse seus pedidos, assinaturas e licenças.',
    actionForm('/api/v1/auth/login', `${email}<div class="password-control">${currentPassword}<button class="button secondary" type="button" data-show-password aria-pressed="false">Mostrar senha</button></div><details class="otp-details"><summary>Uso um autenticador</summary>${otp}</details>`, 'Entrar'), '<a href="/recuperar">Esqueci minha senha</a><a href="/cadastro">Criar conta</a>')));
  app.get('/cadastro', (request, reply) => page(reply, request, 'Criar conta', authSection('Crie sua conta', 'Usaremos seu e-mail para verificar a conta.',
    actionForm('/api/v1/auth/register', field('Nome','name','text','maxlength="100" autocomplete="name" data-optional') + email + newPassword, 'Criar conta'), '<a href="/entrar">Já tenho conta</a><a href="/verificacao">Reenviar verificação</a>')));
  app.get('/recuperar', (request, reply) => page(reply, request, 'Recuperar senha', authSection('Recupere sua senha', 'Informe o endereço usado no cadastro.', actionForm('/api/v1/auth/recovery', email, 'Enviar instruções'), '<a href="/entrar">Voltar para entrar</a>')));
  app.get('/redefinir', (request, reply) => page(reply, request, 'Redefinir senha', authSection('Defina uma nova senha', 'Use o link mais recente recebido no seu e-mail.',
    actionForm('/api/v1/auth/reset', '<input name="token" type="hidden" data-account-token>' + newPassword, 'Atualizar senha'), '<a href="/entrar">Entrar</a><a href="/recuperar">Solicitar novo link</a>')));
  app.get('/verificacao', (request, reply) => page(reply, request, 'Verificação', authSection('Reenvie a verificação', 'Informe o e-mail da conta que deseja confirmar.', actionForm('/api/v1/auth/verification', email, 'Reenviar verificação'))));
  app.get('/verificar', (request, reply) => page(reply, request, 'Confirmar e-mail', authSection('Confirme seu e-mail', 'O link de confirmação só pode ser usado uma vez.',
    actionForm('/api/v1/auth/verify', '<input name="token" type="hidden" data-account-token>', 'Confirmar e-mail'), '<a href="/entrar">Entrar</a><a href="/verificacao">Solicitar novo link</a>')));

  app.get('/conta', async (request, reply) => {
    const account = requireAccount(request, false);
    const profile = await first<{display_name: string}>(db, 'SELECT display_name FROM users WHERE id=$1', [account.userId]);
    const notice = account.verified ? '' : '<div class="callout"><strong>Confirme seu e-mail</strong><p>Abra o link enviado ao seu endereço para usar a loja.</p><a href="/verificacao">Solicitar novo link</a></div>';
    return page(reply, request, 'Minha conta', accountSection(request, 'Visão geral', `<p class="account-email">${html(account.email)}</p>${notice}
      <div class="account-grid">${[['/pedidos','Pedidos','Acompanhe o estado das suas compras.'],['/conta/assinaturas','Assinaturas','Consulte seus planos e renovações.'],['/conta/licencas','Licenças','Veja os acessos vinculados à conta.']].map(([url, label, text]) => `<a href="${url}"><strong>${label} <span aria-hidden="true">↗</span></strong><p>${text}</p></a>`).join('')}</div>${account.verified ? `<details class="form-panel"><summary>Editar perfil</summary>${actionForm('/api/v1/account/profile', field('Nome','name','text', `required maxlength="100" autocomplete="name" value="${html(profile?.display_name)}"`), 'Salvar nome',{method:'PATCH',next:'/conta'})}</details>` : ''}${actionForm('/api/v1/auth/logout', '', 'Sair da conta', { next: '/' })}`));
  });

  app.get('/pedidos', async (request, reply) => {
    const user = requireAccount(request);
    const { page: number } = schema(z.strictObject({ page: z.coerce.number().int().min(1).max(500).default(1) }), request.query);
    const { rows } = await ownedOrders(db, user.userId, (number - 1) * 25);
    const pagination = `<nav class="pager" aria-label="Paginação de pedidos">${number > 1 ? `<a class="button secondary" href="/pedidos?page=${number - 1}">Anterior</a>` : ''}${rows.length === 25 && number < 500 ? `<a class="button secondary" href="/pedidos?page=${number + 1}">Próxima página</a>` : ''}</nav>`;
    const body = rows.length ? table(['Pedido','Estado','Data','Total'], rows.map(order => [`<a href="/pedidos/${html(order.id)}" aria-label="Ver pedido ${html(order.id)}">${html(order.id.slice(0, 8))} ↗</a>`, statuses[order.status], date(order.created_at), currency(order.total)])) : empty('Nenhum pedido nesta página', 'Os pedidos criados na sua conta aparecem aqui.', number > 1 ? '/pedidos' : '/catalogo', number > 1 ? 'Ver primeira página' : 'Explorar catálogo');
    return page(reply, request, 'Pedidos', accountSection(request, 'Pedidos', body + pagination));
  });
  app.get('/pedidos/:id', async (request, reply) => {
    const user = requireAccount(request);
    const order = await ownedOrder(db, user.userId, schema(z.strictObject({ id: uuid }), request.params).id);
    const pending = order.status === 'pending';
    const paid = order.status === 'paid';
    return page(reply, request, 'Detalhes do pedido', accountSection(request, 'Detalhes do pedido', `<div class="callout" role="status"><strong>${statuses[order.status]}</strong>
      ${pending ? '<p>Se você já pagou, aguarde a confirmação do provedor e consulte o pedido novamente.</p>' : paid ? '<p>Seus acessos estão disponíveis na área de licenças.</p>' : order.status === 'failed' ? '<p>Confira seu meio de pagamento e volte ao carrinho para tentar novamente.</p>' : ''}</div>
      <p class="meta">Pedido ${html(order.id)} · ${date(order.created_at)}</p>${table(['Item','Quantidade','Preço unitário'], order.items.map(item => [html(item.name), String(item.quantity), currency(item.unit_amount)]))}
      <p class="total">Total ${currency(order.total)}${order.discount ? ` · Desconto de ${currency(order.discount)}` : ''}</p>
      ${pending && paymentEnabled ? actionForm(`/api/v1/orders/${order.id}/resume`, '', 'Continuar pagamento') : ''}${paid ? '<a class="button primary" href="/conta/licencas">Ver meus acessos</a>' : ''}
      ${pending ? `<a class="button secondary" href="/pedidos/${html(order.id)}">Atualizar estado</a>` : '<a class="back-link" href="/pedidos">← Todos os pedidos</a>'}`));
  });
  app.get('/conta/licencas', async (request, reply) => {
    const { rows } = await ownedEntitlements(db, requireAccount(request).userId);
    const body = rows.length ? table(['Produto','Acesso','Referência','Estado'], rows.map(entry => [html(entry.name), String(entry.seat), html(entry.id), entry.status === 'active' ? 'Ativo' : 'Revogado'])) : empty('Nenhuma licença disponível', 'Acessos de compras confirmadas aparecem aqui.', '/pedidos', 'Ver pedidos');
    return page(reply, request, 'Licenças', accountSection(request, 'Licenças e acessos', body));
  });
  app.get('/conta/assinaturas', async (request, reply) => {
    const { rows } = await ownedSubscriptions(db, requireAccount(request).userId);
    const translation: Record<string, string> = { active: 'Ativa', past_due: 'Pagamento pendente', canceled: 'Cancelada', incomplete: 'Incompleta', incomplete_expired: 'Expirada', unpaid: 'Em atraso', paused: 'Pausada', trialing: 'Em teste' };
    const body = rows.length ? table(['Plano','Estado','Fim do ciclo','Gerenciar'], rows.map(entry => [html(entry.name), entry.cancel_at_period_end ? 'Cancelamento agendado' : html(translation[entry.status] ?? entry.status), entry.period_ends_at ? date(entry.period_ends_at) : 'Indisponível', entry.status === 'active' && !entry.cancel_at_period_end ? `<details><summary>Cancelar renovação</summary>${actionForm(`/api/v1/subscriptions/${entry.order_id}/cancel`, confirm('Confirmo o cancelamento ao fim do ciclo.'), 'Solicitar cancelamento')}</details>` : `<a href="/pedidos/${entry.order_id}">Ver pedido</a>`])) : empty('Nenhuma assinatura registrada', 'As assinaturas confirmadas aparecem aqui.', '/planos', 'Ver planos');
    return page(reply, request, 'Assinaturas', accountSection(request, 'Assinaturas', body));
  });

  app.get('/conta/seguranca', async (request, reply) => {
    const user = requireAccount(request);
    const sessions = (await db.query<{ id: string; label: string; created_at: Date }>(`SELECT id,label,created_at FROM sessions WHERE user_id=$1 AND ${activeSession} ORDER BY created_at DESC LIMIT 50`, [user.userId])).rows;
    const events = await db.query('SELECT action,outcome,created_at FROM security_events WHERE user_id=$1 ORDER BY id DESC LIMIT 15',[user.userId]);
    const mfa = user.hasFactor ? '<p>Autenticação em duas etapas ativa.</p>' : `<p>Ative o autenticador para proteger sua conta. A autenticação em duas etapas é obrigatória na administração.</p>
      ${actionForm('/api/v1/account/mfa/setup', currentPassword, 'Gerar chave do autenticador')}
      <details><summary>Confirmar o código de configuração</summary>${actionForm('/api/v1/account/mfa/confirm', currentPassword + otp, 'Ativar autenticação', { next: '/conta/seguranca' })}</details>`;
    return page(reply, request, 'Segurança', accountSection(request, 'Segurança', `<div class="security-grid"><section class="form-panel"><h2>Autenticação</h2>${mfa}</section>
      <section class="form-panel"><h2>Confirme sua identidade</h2><p>Use uma confirmação recente para operações sensíveis.</p>${actionForm('/api/v1/account/reauthenticate', currentPassword + (user.hasFactor ? otp : ''), 'Confirmar identidade')}</section></div>
      <section class="form-panel"><h2>Alterar senha</h2>${actionForm('/api/v1/auth/change-password',
        field('Senha atual','currentPassword','password','required maxlength="128" autocomplete="current-password"') + newPassword + (user.hasFactor ? otp : ''), 'Alterar senha', { next: '/entrar' })}</section>
      <h2 class="subheading">Atividade de segurança</h2>${events.rows.length ? table(['Evento','Resultado','Data'],events.rows.map(row=>[html(row.action),html(row.outcome),date(row.created_at as Date)])) : '<p>Sem atividade registrada.</p>'}
      <h2 class="subheading">Sessões ativas</h2>${table(['Navegador','Início','Ação'], sessions.map(session => [html(session.label) + (session.id === user.sessionId ? ' · atual' : ''), date(session.created_at), actionForm(`/api/v1/account/sessions/${session.id}`, '', 'Revogar sessão', { method: 'DELETE', next: session.id === user.sessionId ? '/entrar' : '/conta/seguranca' })]))}
      <section class="form-panel privacy-panel"><h2>Seus dados</h2><a href="/api/v1/account/export">Exportar meus dados</a><details><summary>Solicitar exclusão da conta</summary>${actionForm('/api/v1/account/deletion', confirm('Confirmo a solicitação de exclusão.'), 'Enviar solicitação')}</details></section>`));
  });

  app.get('/admin', async (request, reply) => {
    const user = requirePermission(request);
    const metrics = await administrativeMetrics(db, user.permissions);
    return page(reply, request, 'Administração', adminShell(request,'Visão geral',adminDashboard(metrics)));
  });
  app.get('/admin/configuracoes', async (request, reply) => {
    requirePermission(request,'platform:settings');
    const settings = await first<{low_stock_threshold:number}>(db,'SELECT low_stock_threshold FROM platform_settings');
    const permissions = await db.query<{permission:string}>("SELECT permission FROM role_permissions WHERE role='ADMIN' ORDER BY permission");
    return page(reply,request,'Configurações',adminShell(request,'Configurações',
      settingsEditor(settings?.low_stock_threshold??5,permissions.rows.map(row=>row.permission)),'configuracoes'));
  });
  app.get('/admin/produtos/:id/preview', async (request, reply) => {
    requirePermission(request,'catalog:write');
    const {id}=schema(z.strictObject({id:uuid}),request.params);
    const row=await first<{slug:string}>(db,'SELECT slug FROM products WHERE id=$1',[id]);
    if (!row) throw new Problem(404,'not_found','Produto não encontrado.');
    return page(reply,request,'Prévia de produto',productView(await product(db,row.slug,true),false,true));
  });
  app.get('/admin/:section', async (request, reply) => {
    const { section } = schema(z.strictObject({ section: sectionSchema }), request.params);
    const info = adminSections[section];
    const user = requirePermission(request, info.permission);
    const criteria = z.preprocess(value => value === '' ? undefined : value, z.string().optional());
    const pageQuery = schema(z.strictObject({
      page:z.coerce.number().int().min(1).max(500).default(1), edit:uuid.optional(), categoria:slug.max(48).optional(),
      q:z.string().trim().max(100).optional(), category:criteria, status:criteria, stockType:criteria, sort:criteria
    }),request.query);
    let rows:Record<string,unknown>[];
    let more:boolean;
    let controls='';
    let form='';
    let categoryNames = new Map<string,string>();
    if (section==='produtos') {
      const {edit, categoria, ...filters}=pageQuery;
      const filter=schema(productSearch,filters);
      const products=await listProducts(db,filter);
      rows=products.items;
      more=products.more;
      const categories=(await db.query<{slug:string;name:string}>('SELECT slug,name FROM categories WHERE archived_at IS NULL ORDER BY sort_order,name')).rows;
      categoryNames = new Map(categories.map(category=>[category.slug,category.name]));
      controls=productFilters(filter,categories);
      const selected=edit?await first<Record<string,unknown>>(db,'SELECT * FROM products WHERE id=$1',[edit]):undefined;
      if(edit&&!selected)throw new Problem(404,'not_found','Produto não encontrado.');
      form=productEditor(categories,selected);
      if(selected){
        const images=await db.query('SELECT id,alternative,is_primary,width,height FROM product_images WHERE product_id=$1 ORDER BY is_primary DESC,created_at',[edit]);
        const prices=await db.query('SELECT interval,amount,promotional_amount,promotion_starts_at,promotion_ends_at FROM product_prices WHERE product_id=$1 AND active',[edit]);
        const priceHistory=await db.query('SELECT actor_id,current,created_at FROM product_price_history WHERE product_id=$1 ORDER BY id DESC LIMIT 20',[edit]);
        const stock=await db.query('SELECT actor_id,previous,current,reason,created_at FROM inventory_movements WHERE product_id=$1 ORDER BY id DESC LIMIT 20',[edit]);
        form+=productOperations(selected,images.rows,{prices:priceHistory.rows,stock:stock.rows},prices.rows);
      } else form+=bulkProducts(rows);
    } else if(section==='usuarios') {
      const data=await db.query(`${usersProjection} WHERE ($2::text IS NULL OR strpos(lower(u.email||' '||u.display_name),lower($2))>0)
        ORDER BY u.created_at DESC,u.id LIMIT 31 OFFSET $1`,[(pageQuery.page-1)*30,pageQuery.q??null]);
      rows=data.rows.slice(0,30);
      more=data.rows.length>30;
      controls=`<form class="admin-filters" role="search" method="get">${field('Nome ou e-mail','q','search',`maxlength="100" value="${html(pageQuery.q)}"`)}<button class="button secondary">Buscar</button></form>`;
      form=`<details class="form-panel"><summary>Convidar pessoa</summary>${actionForm('/api/v1/admin/users',
        field('Nome','name','text','required maxlength="100" autocomplete="name"')+email+confirm('Confirmo o envio de um convite a este endereço.'),
        'Enviar convite',{next:'/admin/usuarios'})}</details>`;
      if(pageQuery.edit) {
        const selected=await first<Record<string,unknown>>(db,`${usersProjection} WHERE u.id=$1`,[pageQuery.edit]);
        if(!selected)throw new Problem(404,'not_found','Usuário não encontrado.');
        const events=await db.query('SELECT action,outcome,created_at FROM security_events WHERE user_id=$1 ORDER BY id DESC LIMIT 30',[pageQuery.edit]);
        form+=userEditor(selected,events.rows);
      }
    } else {
      rows=(await db.query(info.sql,[(pageQuery.page-1)*30])).rows;
      more=rows.length===30;
      if(section==='categorias'){
        const selected=pageQuery.categoria?await first<Record<string,unknown>>(db,'SELECT * FROM categories WHERE slug=$1',[pageQuery.categoria]):undefined;
        if(pageQuery.categoria&&!selected)throw new Problem(404,'not_found','Categoria não encontrada.');
        form=categoryEditor(selected);
      } else if (section!=='pedidos'||user.permissions.includes('billing:write')) {
        form=adminForm(section);
      }
    }
    const keys = section==='produtos' ? ['name','sku','category','status','stock_quantity','updated_at']
      : section==='usuarios' ? ['display_name','email','role','suspended_at','verified_at','mfa_enabled','last_login_at','created_at']
      : Object.keys(rows[0] ?? {});
    const extraHeaders: Record<string,string> = {
      sku:'SKU',status:'Estado',stock_quantity:'Estoque',display_name:'Nome',role:'Nível de acesso',suspended_at:'Situação',
      mfa_enabled:'MFA',last_login_at:'Último acesso',icon:'Ícone',sort_order:'Posição',archived_at:'Arquivado em',
      user_id:'Usuário',outcome:'Resultado'
    };
    const stockLabels: Record<string,string> = { digital:'Digital', unlimited:'Ilimitado', unavailable:'Indisponível' };
    const filteredUrl=(changes:Record<string,string>)=>{
      const query=new URLSearchParams(changes);
      for(const key of ['q','category','sort','status','stockType'] as const)if(pageQuery[key])query.set(key,pageQuery[key]);
      return html(`/admin/${section}?${query.toString()}`);
    };
    const rendered = rows.map(row => keys.map(key => {
      const value = row[key];
      if (section==='produtos') {
        if (key==='name') return `<a href="${filteredUrl({edit:String(row.id),page:String(pageQuery.page)})}">${html(value)} ↗</a>`;
        if (key==='category') return html(categoryNames.get(String(value))??value);
        if (key==='status') return row.archived_at?'Arquivado':row.active&&row.visible?'Publicado':'Oculto';
        if (key==='stock_quantity' && row.stock_type!=='limited') return html(stockLabels[String(row.stock_type)]??'—');
      }
      if (section==='usuarios' && key==='display_name') return `<a href="${filteredUrl({edit:String(row.id),page:String(pageQuery.page)})}">${html(value||row.email)} ↗</a>`;
      if (section==='usuarios' && key==='suspended_at') return value?'Suspensa':'Ativa';
      if (key==='slug' && section==='categorias') return `<a href="/admin/categorias?categoria=${html(value)}">${html(value)} ↗</a>`;
      if (typeof value==='boolean') return value?'Sim':'Não';
      if (value instanceof Date) return date(value);
      if ((key==='total'||key==='amount') && typeof value==='number') return currency(value);
      return html(value ?? '—');
    }));
    const pageUrl=(number:number)=>filteredUrl({page:String(number)});
    const pagination=`<nav class="pager" aria-label="Paginação administrativa">${pageQuery.page>1?`<a class="button secondary" href="${pageUrl(pageQuery.page-1)}">Anterior</a>`:''}
      ${more&&pageQuery.page<500?`<a class="button secondary" href="${pageUrl(pageQuery.page+1)}">Próxima página</a>`:''}</nav>`;
    const grid=rows.length?table(keys.map(key=>extraHeaders[key]??columns[key]??key),rendered):empty('Nenhum registro nesta página','Revise os filtros ou cadastre um novo registro quando disponível.');
    const content=`${controls}<div class="admin-catalog-results">${grid}</div>${pagination}${form}`;
    return page(reply,request,info.label,adminShell(request,info.label,content,section));
  });
}
