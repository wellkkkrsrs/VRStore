import type { FastifyRequest } from 'fastify';
import type { CartItem, Product } from './catalog.js';
import type { OrderStatus } from './orders.js';

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const html = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, character => entities[character]!);
export const currency = (value: number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(value / 100);
export const date = (value: Date | string) => new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium', timeZone: 'America/Sao_Paulo' }).format(new Date(value));

export const kinds = { produtos: 'Produtos digitais', licencas: 'Licenças', assinaturas: 'Assinaturas', servicos: 'Serviços' };
export const statuses: Record<OrderStatus, string> = { pending: 'Pagamento pendente', paid: 'Pagamento confirmado', failed: 'Pagamento recusado', expired: 'Checkout expirado', refunded: 'Reembolsado', disputed: 'Pagamento em contestação' };
const cycles = { once: 'Pagamento único', month: 'Mensal', year: 'Anual' };
const suffix = { once: '', month: '/mês', year: '/ano' };

export function layout(request: FastifyRequest, title: string, content: string) {
  const pathname = request.url.split('?')[0] ?? '/';
  const nav = (url: string, label: string) => `<a href="${url}"${pathname === url ? ' aria-current="page"' : ''}>${label}</a>`;
  return `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#f5f5ef"><title>${html(title)} · VRStore</title><link rel="stylesheet" href="/assets/store.css"><script defer src="/assets/store.js"></script></head>
<body><a class="skip" href="#main">Ir para o conteúdo</a><header class="site-header"><div class="frame header-inner">
  <a class="wordmark" href="/" aria-label="VRStore, início"><span class="brand-mark" aria-hidden="true"></span><span>VR<span class="wordmark-light">Store</span></span></a>
  <nav class="primary-nav" aria-label="Navegação principal">${nav('/catalogo', 'Catálogo')}${nav('/planos', 'Planos')}</nav>
  <div class="header-actions">${request.storefrontOnly ? '' : `${nav(request.identity ? '/conta' : '/entrar', request.identity ? 'Minha conta' : 'Entrar')}
    <a class="header-cart" href="/carrinho"${pathname === '/carrinho' ? ' aria-current="page"' : ''}><span class="bag-icon" aria-hidden="true"></span><span>Carrinho</span></a>`}</div>
</div></header><main id="main" tabindex="-1">${content}</main><footer class="site-footer"><div class="frame footer-inner">
  <a class="wordmark" href="/"><span class="brand-mark" aria-hidden="true"></span><span>VR<span class="wordmark-light">Store</span></span></a>
  <nav aria-label="Rodapé">${nav('/catalogo', 'Catálogo')}${request.storefrontOnly ? '' : nav('/conta', 'Minha conta')}${nav('/privacidade', 'Privacidade')}</nav>
</div></footer></body></html>`;
}

export function pageTitle(eyebrow: string, title: string, summary?: string) {
  return `<header class="page-title"><p class="eyebrow">${html(eyebrow)}</p><h1>${html(title)}</h1>${summary ? `<p>${html(summary)}</p>` : ''}</header>`;
}

export function empty(title: string, message: string, href?: string, label?: string) {
  return `<div class="empty"><span class="empty-mark" aria-hidden="true">○</span><h2>${html(title)}</h2><p>${html(message)}</p>${href ? `<a class="button secondary" href="${html(href)}">${html(label)}</a>` : ''}</div>`;
}

export function errorView(status: number, code: string, message: string) {
  const denied = status === 401 || status === 403;
  const verification = code === 'verification_required';
  const reauth = code === 'reauthentication_required';
  const href = status === 401 ? '/entrar' : verification ? '/verificacao' : reauth || status === 403 ? '/conta/seguranca' : '/catalogo';
  const label = status === 401 ? 'Entrar' : verification ? 'Solicitar novo e-mail' : reauth || status === 403 ? 'Abrir segurança' : 'Voltar ao catálogo';
  return `<section class="frame section narrow">${pageTitle('VRStore', denied ? (status === 401 ? 'Acesse sua conta' : 'Acesso restrito') : status === 404 ? 'Página indisponível' : 'A página encontrou um problema', message)}<a class="button primary" href="${href}">${label}</a></section>`;
}

export function hero() {
  return `<section class="frame hero-frame"><div class="hero"><div class="hero-content"><p class="eyebrow hero-kicker"><span></span> Loja de produtos digitais</p><h1>Seu SaaS,<br><em>em boas mãos.</em></h1>
  <p>Encontre licenças, assinaturas e serviços para colocar suas ferramentas em uso.</p><div class="hero-actions"><a href="#catalogo" class="button accent">Explorar catálogo <span aria-hidden="true">↘</span></a><a href="/planos" class="hero-link">Comparar planos <span aria-hidden="true">→</span></a></div></div>
  <div class="hero-art" aria-hidden="true"><div class="art-ring ring-outer"></div><div class="art-ring ring-inner"></div><div class="art-core"><span></span><span></span><span></span></div><i class="art-cross cross-top">+</i><i class="art-cross cross-bottom">+</i></div></div></section>`;
}

function cover(category: Product['category']) {
  return `<div class="product-art art-${category}" aria-hidden="true"><span></span><span></span><span></span></div>`;
}

export function productCard(product: Product) {
  const price = product.prices[0];
  if (!price) return '';
  return `<article class="product-card">${cover(product.category)}<div class="product-copy"><p class="eyebrow">${html(kinds[product.category])}</p><h3><a href="/produto/${html(product.slug)}">${html(product.name)}</a></h3>
  <p class="product-description">${html(product.description)}</p><div class="product-foot"><div>${product.prices.length > 1 ? '<small>A partir de</small>' : ''}<strong>${currency(price.amount)}</strong><span>${suffix[price.interval]}</span></div><a class="circle-link" href="/produto/${html(product.slug)}" aria-label="Ver ${html(product.name)}">↗</a></div></div></article>`;
}

export function catalogView(data: { items: Product[]; more: boolean; page: number }, filter: { category?: keyof typeof kinds; q?: string }, home = false) {
  const base = home ? '/' : '/catalogo';
  const params = (category?: string, page?: number) => {
    const query = new URLSearchParams();
    if (category) query.set('category', category);
    if (filter.q) query.set('q', filter.q);
    if (page && page > 1) query.set('page', String(page));
    return `${base}${query.size ? `?${query}` : ''}${home ? '#catalogo' : ''}`;
  };
  const tabs = [['', 'Todos'], ...Object.entries(kinds)].map(([id, label]) => `<a ${id === (filter.category ?? '') ? 'aria-current="true" ' : ''}href="${html(params(id))}">${html(label)}</a>`).join('');
  const filtered = Boolean(filter.category || filter.q);
  return `${home ? hero() : ''}<section class="frame section catalog" id="catalogo" aria-label="Catálogo"><div class="catalog-heading"><div><p class="eyebrow">Explore a loja</p>${home ? '<h2>Catálogo</h2>' : '<h1>Catálogo</h1>'}</div>
    <form class="search" action="${base}${home ? '#catalogo' : ''}" method="get" role="search"><label class="visually-hidden" for="catalog-search">Buscar no catálogo</label>${filter.category ? `<input type="hidden" name="category" value="${html(filter.category)}">` : ''}
      <input id="catalog-search" type="search" name="q" placeholder="Buscar produtos" value="${html(filter.q)}" maxlength="80"><button type="submit" class="search-button" aria-label="Buscar"><span aria-hidden="true"></span></button></form></div>
  <nav class="filters" aria-label="Categorias">${tabs}</nav>
  ${data.items.length ? `<div class="product-grid">${data.items.map(productCard).join('')}</div>` :
    empty(filtered ? 'Nenhuma oferta encontrada' : 'Catálogo sem ofertas publicadas', filtered ? 'Experimente outro termo ou explore todas as categorias.' : 'Os produtos e planos aparecerão aqui quando estiverem disponíveis.', filtered ? base : '/planos', filtered ? 'Limpar filtros' : 'Ver planos')}
  ${data.page > 1 || data.more ? `<nav class="pager" aria-label="Paginação">${data.page > 1 ? `<a class="button secondary" href="${html(params(filter.category, data.page - 1))}">Anterior</a>` : ''}${data.more ? `<a class="button secondary" href="${html(params(filter.category, data.page + 1))}">Próxima página</a>` : ''}</nav>` : ''}</section>`;
}

export function actionForm(api: string, fields: string, label: string, options: { next?: string; method?: string; className?: string } = {}) {
  return `<form class="action-form ${html(options.className)}" data-api="${api}" data-method="${options.method ?? 'POST'}"${options.next ? ` data-next="${options.next}"` : ''}>
    ${fields}<button class="button primary" type="submit">${html(label)}</button><p class="form-status" role="status" aria-live="polite" hidden></p></form>`;
}

export function field(label: string, name: string, type = 'text', attributes = '') {
  return `<label class="field"><span>${html(label)}</span><input name="${name}" type="${type}" ${attributes}></label>`;
}

export function productView(product: Product, canBuy: boolean, storefrontOnly = false) {
  const prices = product.prices.map((price, index) => `<label class="price-choice"><input type="radio" name="priceId" value="${html(price.id)}" ${index === 0 ? 'checked' : ''}><span>${cycles[price.interval]}</span><strong>${currency(price.amount)}${suffix[price.interval]}</strong></label>`).join('');
  return `<section class="frame section"><a class="back-link" href="/catalogo">← Catálogo</a><div class="detail-grid"><div class="detail-cover">${cover(product.category)}</div><div>
    ${pageTitle(kinds[product.category], product.name, product.description)}${canBuy ? actionForm('/api/v1/cart/items', `<fieldset><legend>Escolha sua oferta</legend>${prices}</fieldset><input type="hidden" name="quantity" data-type="number" value="1">`, 'Adicionar ao carrinho', { method: 'PUT', next: '/carrinho' }) : `<div class="price-stack">${product.prices.map(price => `<p><strong>${currency(price.amount)}</strong> ${cycles[price.interval]}</p>`).join('')}</div>${storefrontOnly ? '' : '<a class="button primary" href="/entrar">Entrar para comprar</a>'}`}</div></div></section>`;
}

export function plansView(items: Product[]) {
  return `<section class="frame section">${pageTitle('Assinaturas', 'Compare os planos', 'Compare os valores e os ciclos de cobrança disponíveis para cada plano.')}
    ${items.length ? `<div class="data-table"><table><thead><tr><th scope="col">Plano</th><th scope="col">Mensal</th><th scope="col">Anual</th><th scope="col">Oferta</th></tr></thead><tbody>${items.map(product => `<tr><th scope="row">${html(product.name)}</th>${(['month', 'year'] as const).map(interval => { const option = product.prices.find(price => price.interval === interval); return `<td>${option ? currency(option.amount) : 'Indisponível'}</td>`; }).join('')}<td><a href="/produto/${html(product.slug)}" aria-label="Ver ${html(product.name)}">Ver plano ↗</a></td></tr>`).join('')}</tbody></table></div>` : empty('Nenhuma assinatura disponível', 'Os ciclos de cobrança aparecem aqui assim que as assinaturas forem publicadas.', '/catalogo', 'Explorar catálogo')}</section>`;
}

export function cartView(items: CartItem[], enabled: boolean) {
  const subtotal = items.reduce((sum, item) => sum + (item.available ? item.amount * item.quantity : 0), 0);
  const lines = items.map(item => `<article class="cart-line"><div><a href="/produto/${html(item.slug)}"><strong>${html(item.name)}</strong></a><small>${item.available ? cycles[item.interval] : 'Oferta indisponível'}</small></div>
    ${item.available && item.interval === 'once' ? actionForm('/api/v1/cart/items', `<input type="hidden" name="priceId" value="${html(item.id)}">${field('Quantidade', 'quantity', 'number', `min="1" max="20" value="${item.quantity}" required data-type="number"`)}`, 'Atualizar', { method: 'PUT', next: '/carrinho', className: 'quantity-form' }) : `<span>Qtd. ${item.quantity}</span>`}
    <strong>${currency(item.amount * item.quantity)}</strong>${actionForm(`/api/v1/cart/items/${item.id}`, '', 'Remover', { method: 'DELETE', next: '/carrinho', className: 'remove-form' })}</article>`).join('');
  return `<section class="frame section">${pageTitle('Sua compra', 'Carrinho')}${items.length ? `<div class="checkout-grid"><div>${lines}</div><aside class="summary"><h2>Resumo</h2><p>Subtotal <strong>${currency(subtotal)}</strong></p>
    ${items.some(item => !item.available) ? '<p class="callout">Remova as ofertas indisponíveis para continuar.</p>' : enabled ? '<a class="button primary" href="/checkout">Revisar pagamento →</a>' : '<p class="callout">O pagamento está temporariamente indisponível. Os itens permanecem no carrinho.</p><button class="button primary" disabled>Revisar pagamento</button>'}<a href="/catalogo" class="back-link">Continuar explorando</a></aside></div>` : empty('Seu carrinho está vazio', 'Explore as ofertas e adicione os produtos que você quer comprar.', '/catalogo', 'Explorar catálogo')}</section>`;
}

export function checkoutView(items: CartItem[], enabled: boolean) {
  const usable = enabled && items.length > 0 && items.every(item => item.available);
  return `<section class="frame section narrow"><a class="back-link" href="/carrinho">← Carrinho</a>${pageTitle('Sua compra', 'Revisar pagamento', 'Confira os itens. O pagamento é concluído no ambiente seguro do Stripe.')}
    <div class="summary"><h2>Itens do pedido</h2>${items.map(item => `<p><span>${html(item.name)} × ${item.quantity}${item.available ? '' : ' · indisponível'}</span><strong>${currency(item.amount * item.quantity)}</strong></p>`).join('')}
    ${usable ? actionForm('/api/v1/checkout', `<input type="hidden" name="items" data-type="json" value="${html(JSON.stringify(items.map(item => ({ priceId: item.id, quantity: item.quantity }))))}">${field('Cupom (opcional)', 'coupon', 'text', 'maxlength="32" data-optional')}`, 'Ir para o Stripe →') : '<p class="callout">O checkout está indisponível. Revise o carrinho ou tente novamente mais tarde.</p><button class="button primary" disabled>Ir para o Stripe</button>'}</div></section>`;
}

export function accountNav(showAdmin: boolean) {
  return `<nav class="account-nav" aria-label="Navegação da conta"><a href="/conta">Visão geral</a><a href="/pedidos">Pedidos</a><a href="/conta/assinaturas">Assinaturas</a><a href="/conta/licencas">Licenças</a><a href="/conta/seguranca">Segurança</a>${showAdmin ? '<a href="/admin">Administração</a>' : ''}</nav>`;
}

export function table(headers: string[], rows: string[][]) {
  return `<div class="data-table" tabindex="0" role="region" aria-label="Tabela de registros"><table><thead><tr>${headers.map(title => `<th scope="col">${html(title)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
