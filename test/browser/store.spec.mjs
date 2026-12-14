import { mkdir } from 'node:fs/promises';
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const evidenceDirectory = process.env.VRSTORE_EVIDENCE_DIR;

async function accessible(page) {
  const scan = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  expect(scan.violations.map(violation => ({ id: violation.id, nodes: violation.nodes.map(node => node.target) }))).toEqual([]);
}

test('catalog, focus, access boundary and full cart interactions', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Catálogo', exact: true })).toBeVisible();
  await expect.poll(() => page.locator('.hero-art img').evaluate(image => image.naturalWidth)).toBe(1440);
  const fonts = await page.evaluate(async () => {
    const loaded = await document.fonts.load('400 16px Sora');
    return loaded.map(font => font.status);
  });
  expect(fonts).toContain('loaded');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Ir para o conteúdo' })).toBeFocused();
  await expect(page.getByRole('link', { name: 'Ir para o conteúdo' })).toHaveCSS('outline-style', 'solid');
  await page.keyboard.press('Escape');
  await page.locator('h1').click();
  expect(await page.locator('html').evaluate(el => el.scrollWidth)).toBe(testInfo.project.use.viewport.width);
  await accessible(page);
  if (evidenceDirectory) {
    await mkdir(evidenceDirectory, { recursive: true });
    await page.screenshot({ path: `${evidenceDirectory}/${testInfo.project.name}.png`, fullPage: true });
  }

  await page.getByRole('searchbox', { name: 'Buscar no catálogo' }).fill('sem resultados para esta pesquisa extensa');
  await page.getByRole('button', { name: 'Buscar' }).click();
  await expect(page.getByRole('heading', { name: 'Nenhuma oferta encontrada' })).toBeVisible();
  await page.getByRole('link', { name: 'Limpar filtros' }).click();
  await expect(page.getByRole('link', { name: 'Studio License', exact: true })).toBeVisible();

  await page.goto('/pedidos');
  await expect(page.getByRole('heading', { name: 'Acesse sua conta' })).toBeVisible();
  await page.getByRole('main').getByRole('link', { name: 'Entrar' }).click();
  await accessible(page);
  await page.getByLabel('E-mail').fill(`${testInfo.project.name}@example.test`);
  await page.getByLabel('Senha').fill('incorreta');
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('status')).toHaveText('E-mail ou senha inválidos.');

  await page.route('**/api/v1/auth/login', async route => {
    await new Promise(resolve => setTimeout(resolve, 500));
    await route.continue();
  });
  await page.getByLabel('Senha').fill('browser-test-password');
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('button', { name: 'Aguarde…' })).toBeDisabled();
  await expect(page.getByRole('heading', { name: 'Visão geral' })).toBeVisible();
  await page.locator('nav[aria-label="Navegação da conta"]').getByRole('link', { name: 'Pedidos' }).click();
  await page.getByRole('link', { name: /^Ver pedido/ }).click();
  await expect(page.getByRole('status')).toContainText('Pagamento pendente');
  await expect(page.getByRole('table')).toContainText('Studio License');
  await expect(page.getByText('Pagamento confirmado', { exact: true })).toHaveCount(0);
  await page.goto('/produto/studio-license');
  await page.getByRole('button', { name: 'Adicionar ao carrinho' }).click();
  await expect(page.getByRole('heading', { name: 'Carrinho', exact: true })).toBeVisible();
  await expect(page.getByRole('main').getByRole('link', { name: 'Studio License' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Revisar pagamento' })).toBeDisabled();
  await page.getByLabel('Quantidade').fill('2');
  await Promise.all([
    page.waitForEvent('load'),
    page.getByRole('button', { name: 'Atualizar' }).click()
  ]);
  await expect(page.getByLabel('Quantidade')).toHaveValue('2');
  await accessible(page);
  await page.getByRole('button', { name: 'Remover' }).click();
  await expect(page.getByRole('heading', { name: 'Seu carrinho está vazio' })).toBeVisible();
});

test('mobile and desktop contain long offer titles', async ({ page }, testInfo) => {
  await page.goto('/produto/studio-license');
  await page.locator('h1').evaluate(title => { title.textContent = 'Licença para planejamento e implantação de fluxos administrativos especializados em equipes distribuídas'; });
  expect(await page.locator('html').evaluate(el => el.scrollWidth)).toBe(testInfo.project.use.viewport.width);
  await expect(page.getByRole('main').getByRole('link', { name: 'Entrar para comprar' })).toBeVisible();
});

test('owner can search the administration and preview a product', async ({ page, context }, testInfo) => {
  await context.addCookies([{name:'vr_session',value:`vrstore-browser-owner-${testInfo.project.name}`.padEnd(43,'0'),
    url:testInfo.project.use.baseURL}]);
  await page.goto('/admin');
  await expect(page.getByRole('heading',{name:'Visão geral',exact:true})).toBeVisible();
  await expect(page.getByText('Receita em 30 dias')).toBeVisible();
  await page.getByRole('navigation',{name:'Administração',exact:true}).getByRole('link',{name:'Produtos',exact:true}).click();
  await page.getByLabel('Nome, SKU ou identificador').fill('Studio License');
  await page.getByRole('button',{name:'Filtrar'}).click();
  const productRow=page.getByRole('row').filter({hasText:'Studio License'});
  await expect(productRow).toBeVisible();
  await productRow.getByRole('link').click();
  await expect(page.getByRole('heading',{name:'Editar produto'})).toBeVisible();
  if(evidenceDirectory) await page.screenshot({path:`${evidenceDirectory}/admin-${testInfo.project.name}.png`,fullPage:true});
  await page.getByRole('link',{name:'Pré-visualizar produto'}).click();
  await expect(page.getByRole('heading',{name:'Studio License',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Adicionar ao carrinho'})).toHaveCount(0);
});
