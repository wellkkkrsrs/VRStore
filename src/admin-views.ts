import type { FastifyRequest } from 'fastify';
import { adminSections, administrativeMetrics } from './admin.js';
import { icons } from './admin-catalog.js';
import { primaryRoles } from './admin-accounts.js';
import { actionForm, currency, date, empty, field, html, pageTitle, table } from './views.js';

export const confirmed = (label: string) => `<label class="confirm"><input name="confirm" type="checkbox" data-type="boolean" required> ${html(label)}</label>`;
const checked = (value: boolean) => value ? ' checked' : '';
const input = (label: string, name: string, value: unknown, attributes = '', type = 'text') =>
  field(label, name, type, `value="${html(value)}" ${attributes}`);
const options = (entries: [string,string][], value: unknown) => entries.map(([key,label]) =>
  `<option value="${html(key)}"${key===value?' selected':''}>${html(label)}</option>`).join('');
const select = (label: string, name: string, entries: [string,string][], value: unknown, attributes = '') =>
  `<label class="field"><span>${html(label)}</span><select name="${name}" ${attributes}>${options(entries,value)}</select></label>`;
const checkbox = (label: string, name: string, value: boolean) =>
  `<label class="confirm"><input name="${name}" type="checkbox" data-type="boolean"${checked(value)}> ${html(label)}</label>`;
const iconLabels: Record<typeof icons[number],string> = {
  box:'Caixa', key:'Chave', repeat:'Renovação', tool:'Ferramenta', download:'Download'
};

export function adminShell(request: FastifyRequest, title: string, content: string, section?: string) {
  const permissions = request.identity?.permissions ?? [];
  const nav = [['','Visão geral'], ...Object.entries(adminSections).filter(([, entry]) => permissions.includes(entry.permission)).map(([key, entry]) => [key, entry.label])];
  if (permissions.includes('platform:settings')) nav.push(['configuracoes','Configurações']);
  return `<div class="frame admin-layout"><details open class="admin-sidebar"><summary>Menu administrativo</summary>
    <nav aria-label="Administração">${nav.map(([key,label])=>`<a href="/admin${key?'/'+key:''}"${(section??'')===key?' aria-current="page"':''}>${html(label)}</a>`).join('')}</nav></details>
    <section class="admin-workspace"><nav class="breadcrumbs" aria-label="Caminho"><a href="/conta">Minha conta</a><span aria-hidden="true">/</span><a href="/admin">Administração</a>${section?`<span aria-hidden="true">/</span><span aria-current="page">${html(title)}</span>`:''}</nav>
    ${pageTitle('',title)}${content}</section></div>`;
}

export function adminDashboard(metrics: Awaited<ReturnType<typeof administrativeMetrics>>) {
  const labels: Record<string,string> = { products:'Produtos',active:'Ativos',unavailable:'Indisponíveis',low_stock:'Estoque baixo',pending:'Pedidos pendentes',paid:'Pedidos pagos',customers:'Clientes' };
  const counts = Object.entries({...metrics.catalog,...metrics.orders,...metrics.customers}).map(([key,value])=>
    `<div><dt>${html(labels[key]??key)}</dt><dd>${html(value)}</dd></div>`).join('');
  const revenue = metrics.revenue ? `<div><dt>Receita em 30 dias</dt><dd>${currency(Number(metrics.revenue.last_30_days))}</dd></div>` : '';
  return `<dl class="admin-metrics">${counts}${revenue}</dl>
    <h2 class="subheading">Pedidos recentes</h2>${metrics.recentOrders.length
      ? table(['Pedido','Estado','Data'],metrics.recentOrders.map(row=>[html(row.id),html(row.status),date(row.created_at as Date)]))
      : empty('Sem pedidos para exibir','Os pedidos aparecem conforme forem recebidos e estiverem dentro da sua permissão.')}
    ${metrics.recentActivity.length?`<h2 class="subheading">Atividade administrativa recente</h2>${table(['Ação','Recurso','Data'],metrics.recentActivity.map(row=>[html(row.action),html(row.resource_id),date(row.created_at as Date)]))}`:''}`;
}

export function productEditor(categories: {slug:string;name:string}[], edit?: Record<string, unknown>) {
  const target = edit ? `/api/v1/admin/products/${html(edit.id)}` : '/api/v1/admin/products';
  const listing = '/admin/produtos';
  const values = edit ?? {};
  const configuration = `<div class="admin-field-grid">${input('Nome','name',values.name,'required maxlength="100"')}
    ${input('Identificador na URL','slug',values.slug,'required maxlength="96"')}
    ${input('SKU','sku',values.sku,'maxlength="48" data-nullable')}
    ${select('Categoria','category',categories.map(category=>[category.slug,category.name]),values.category,'required')}
    ${select('Tipo de produto','productType',[['digital','Digital'],['license','Licença'],['subscription','Assinatura'],['service','Serviço']],values.product_type)}
    ${select('Ícone','icon',icons.map(icon=>[icon,iconLabels[icon]]),values.icon)}
    ${select('Estoque','stockType',[['digital','Digital'],['unlimited','Ilimitado'],['limited','Limitado'],['unavailable','Indisponível']],values.stock_type)}
    ${input('Limite por cliente','purchaseLimit',values.purchase_limit,'min="1" max="10000" data-type="number" data-nullable','number')}
    ${input('Tags separadas por vírgula','tags',Array.isArray(values.tags)? values.tags.join(', '):'','maxlength="420" data-type="list"')}
    ${input('Chave do direito no SaaS','entitlementKey',values.entitlement_key,'required maxlength="100"')}
    </div>${input('Descrição curta','shortDescription',values.short_description,'maxlength="240" data-nullable')}
    <label class="field"><span>Descrição completa</span><textarea name="description" minlength="12" maxlength="1600" required>${html(values.description)}</textarea></label>
    <div class="admin-inline">${checkbox('Disponível no catálogo','active',edit?.active===true)}
    ${checkbox('Visível publicamente','visible',edit?.visible!==false)}</div>`;
  if (edit?.archived_at) return empty('Produto arquivado','O histórico da oferta permanece disponível.') + `<a class="button secondary" href="${listing}">Voltar aos produtos</a>`;
  return `<section class="form-panel"><h2>${edit?'Editar produto':'Cadastrar produto'}</h2>
    ${edit ? `<p class="meta">Referência ${html(edit.id)}</p>` : ''}
    ${actionForm(target,configuration,'Salvar produto',{method:edit?'PATCH':'POST',next:edit?`${listing}?edit=${html(edit.id)}`:listing})}</section>`;
}

export function productOperations(edit: Record<string, unknown>, images: Record<string, unknown>[], history: {prices:Record<string,unknown>[];stock:Record<string,unknown>[]}, currentPrices: Record<string,unknown>[]) {
  const api=`/api/v1/admin/products/${html(edit.id)}`;
  const next=`/admin/produtos?edit=${html(edit.id)}`;
  const interval=[['once','Pagamento único'],['month','Mensal'],['year','Anual']] as [string,string][];
  const price = actionForm(api+'/price',select('Ciclo','interval',interval,'once')+
    input('Valor em centavos','amount','','required min="100" max="10000000" data-type="number"','number')+
    `<details><summary>Agendar promoção</summary>${input('Preço promocional em centavos','amount','','min="100" data-optional data-type="number" data-group="promotion"','number')}
    ${input('Início','startsAt','','data-optional data-type="date" data-group="promotion"','datetime-local')}
    ${input('Fim','endsAt','','data-optional data-type="date" data-group="promotion"','datetime-local')}</details>`+
    confirmed('Confirmo a mudança do preço para novas compras.'),'Publicar preço',{method:'PATCH',next});
  const stock = edit.stock_type==='limited' ? actionForm(api+'/inventory-adjustments',
    input('Variação do estoque','delta','','required data-type="number"','number')+input('Motivo','reason','','required maxlength="220"')+
    confirmed('Confirmo o ajuste no saldo.'),'Ajustar estoque',{next}) : '<p>Selecione estoque limitado para registrar ajustes.</p>';
  const file = `<label class="field"><span>Arquivo JPEG, PNG ou WebP</span><input name="image" type="file" accept="image/jpeg,image/png,image/webp" required data-image-upload></label>
    <img class="image-preview" alt="Prévia da imagem selecionada" hidden>`;
  const imageForm = actionForm(api+'/images',file+input('Descrição da imagem','alternative','','required maxlength="160"')+
    checkbox('Usar como imagem principal','primary',false),'Adicionar imagem',{next});
  const imageList = images.map(image=>`<article><img src="/media/${html(image.id)}" alt="${html(image.alternative)}" width="${html(image.width)}" height="${html(image.height)}" loading="lazy">
    <p>${image.is_primary?'Principal · ':''}${html(image.alternative)}</p>${edit.archived_at?'':actionForm(api+'/images/'+html(image.id),confirmed('Confirmo a remoção desta imagem.'),'Remover imagem',{method:'DELETE',next,className:'destructive-action'})}</article>`).join('');
  const copy = actionForm(api+'/duplicate',input('Nome da cópia','name','','required maxlength="100"')+
    input('Novo identificador na URL','slug','','required maxlength="96"'),'Criar cópia em rascunho',{next:'/admin/produtos'});
  const archive = actionForm(api,confirmed('Confirmo o arquivamento desta oferta.'),'Arquivar produto',{method:'DELETE',next:'/admin/produtos',className:'destructive-action'});
  const prices = currentPrices.map(row=>[html(interval.find(([id])=>id===row.interval)?.[1]??row.interval),currency(Number(row.amount)),
    row.promotional_amount?currency(Number(row.promotional_amount)):'—',row.promotion_starts_at?date(row.promotion_starts_at as Date):'—',
    row.promotion_ends_at?date(row.promotion_ends_at as Date):'—']);
  const pastPrices = history.prices.map(row=>[date(row.created_at as Date),html(row.actor_id),
    currency(Number((row.current as {amount:number}).amount))]);
  const pastStock = history.stock.map(row=>[date(row.created_at as Date),html(row.previous),html(row.current),html(row.reason),html(row.actor_id ?? 'Sistema')]);
  return `<div class="admin-inline"><a class="button secondary" href="/admin/produtos/${html(edit.id)}/preview">Pré-visualizar produto</a></div>
    <details class="form-panel"><summary>Preço e promoções</summary>${prices.length?table(['Ciclo','Preço','Promoção','Início','Fim'],prices):''}${edit.archived_at?'':price}</details>
    <details class="form-panel"><summary>Estoque · ${html(edit.stock_quantity)}</summary>${edit.archived_at?'':stock}</details>
    <details class="form-panel"><summary>Imagens · ${images.length}</summary><div class="admin-images">${imageList}</div>${edit.archived_at?'':imageForm}</details>
    <details class="form-panel"><summary>Histórico de preço e estoque</summary>
      ${pastPrices.length?table(['Data','Administrador','Novo preço'],pastPrices):'<p>Sem alterações de preço registradas.</p>'}
      ${pastStock.length?table(['Data','Anterior','Atual','Motivo','Responsável'],pastStock):'<p>Sem movimentações de estoque.</p>'}</details>
    <details class="form-panel"><summary>Duplicar ou arquivar</summary>${copy}${edit.archived_at?'':archive}</details>`;
}

export function productFilters(filter: {q?:string;category?:string;status?:string;sort:string;stockType?:string}, categories: {slug:string;name:string}[]) {
  return `<form class="admin-filters" method="get" action="/admin/produtos" role="search">
    ${input('Nome, SKU ou identificador','q',filter.q,'maxlength="100"')}
    ${select('Categoria','category',[['','Todas'],...categories.map(({slug,name})=>[slug,name] as [string,string])],filter.category,'data-filter')}
    ${select('Estado','status',[['','Todos'],['active','Ativos'],['inactive','Inativos'],['archived','Arquivados']],filter.status,'data-filter')}
    ${select('Estoque','stockType',[['','Todos'],['digital','Digital'],['limited','Limitado'],['unlimited','Ilimitado'],['unavailable','Indisponível']],filter.stockType,'data-filter')}
    ${select('Ordenar','sort',[['recent','Mais recentes'],['name','Nome'],['stock','Estoque']],filter.sort)}
    <button class="button secondary">Filtrar</button></form>`;
}

export function bulkProducts(rows: Record<string,unknown>[]) {
  if (!rows.length) return '';
  const choices = rows.map(row=>`<option value="${html(row.id)}">${html(row.name)}</option>`).join('');
  return `<details class="form-panel"><summary>Alterar disponibilidade em massa</summary>${actionForm('/api/v1/admin/products/bulk-status',
    `<label class="field"><span>Produtos</span><select name="ids" multiple size="5" required data-type="multiple">${choices}</select></label>`+
    select('Novo estado','status',[['active','Ativo'],['inactive','Inativo'],['archived','Arquivado']],'inactive')+
    confirmed('Confirmo a atualização dos produtos selecionados.'),'Atualizar produtos',{next:'/admin/produtos',className:'destructive-action'})}</details>`;
}

export function categoryEditor(row?: Record<string,unknown>) {
  const path='/api/v1/admin/categories'+(row?'/'+html(row.slug):'');
  const fields=(row?'':input('Identificador na URL','slug','','required maxlength="48"'))+
    input('Nome','name',row?.name,'required maxlength="80"')+
    select('Ícone','icon',icons.map(icon=>[icon,iconLabels[icon]]),row?.icon)+
    input('Posição','sortOrder',row?.sort_order??0,'required min="0" max="10000" data-type="number"','number')+
    checkbox('Categoria ativa','active',row?.active!==false);
  return `<section class="form-panel"><h2>${row?'Editar categoria':'Criar categoria'}</h2>
    ${row?.archived_at?'<p>Categoria arquivada.</p>':actionForm(path,fields,'Salvar categoria',{method:row?'PATCH':'POST',next:'/admin/categorias'})}
    ${row && !row.archived_at?actionForm(path,confirmed('Confirmo o arquivamento da categoria.'),'Arquivar categoria',{method:'DELETE',next:'/admin/categorias',className:'destructive-action'}):''}</section>`;
}

export function userEditor(row: Record<string,unknown>, events: Record<string,unknown>[]) {
  const path=`/api/v1/admin/users/${html(row.id)}`;
  const next=`/admin/usuarios?edit=${html(row.id)}`;
  const changeRole=actionForm(path+'/role',select('Nível de acesso','role',primaryRoles.map(role=>[role,role]),row.role)+
    confirmed('Confirmo a alteração de acesso e a revogação das sessões.'),'Alterar nível',{method:'PATCH',next,className:'destructive-action'});
  const status=row.suspended_at?'active':'suspended';
  const changeStatus=actionForm(path+'/status',`<input name="status" type="hidden" value="${status}">`+
    confirmed(status==='active'?'Confirmo a reativação desta conta.':'Confirmo a suspensão desta conta.'),status==='active'?'Reativar conta':'Suspender conta',{method:'PATCH',next,className:'destructive-action'});
  const revoke=actionForm(path+'/sessions',confirmed('Confirmo que as sessões serão encerradas.'),'Revogar sessões',{method:'DELETE',next,className:'destructive-action'});
  return `<section class="form-panel"><h2>${html(row.display_name||row.email)}</h2><p>${html(row.email)}</p>
    <div class="admin-field-grid">${changeRole}${changeStatus}${revoke}</div><h3>Atividade de segurança</h3>
    ${events.length?table(['Evento','Resultado','Data'],events.map(event=>[html(event.action),html(event.outcome),date(event.created_at as Date)])):'<p>Sem atividade de segurança registrada.</p>'}</section>`;
}

export function settingsEditor(lowStock: number, permissions: string[]) {
  const choices=[['catalog:write','Gerir catálogo'],['orders:read','Consultar pedidos'],['coupons:write','Gerir descontos']] as [string,string][];
  const rights=`<label class="field"><span>Permissões dos administradores</span><select name="permissions" multiple data-type="multiple">
    ${choices.map(([key,label])=>`<option value="${key}"${permissions.includes(key)?' selected':''}>${label}</option>`).join('')}</select></label>`;
  return `<section class="form-panel">${actionForm('/api/v1/admin/settings',input('Limite do alerta de estoque baixo','lowStockThreshold',lowStock,
    'min="0" max="10000" required data-type="number"','number')+rights+confirmed('Confirmo as mudanças de configuração.'),'Salvar configurações',
    {method:'PATCH',next:'/admin/configuracoes',className:'destructive-action'})}</section>`;
}
