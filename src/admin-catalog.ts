import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Database, Query } from './db.js';
import { audit, first } from './db.js';
import { categoryFilter, intervals } from './catalog.js';
import { Problem, requirePermission, schema, slug, uuid } from './http.js';
import { stockMovement, type Stock } from './inventory.js';
import { ensureAdminWrite } from './session-policy.js';

const idParam = z.strictObject({ id: uuid });
const confirm = z.strictObject({ confirm: z.literal(true) });
export const icons = ['box','key','repeat','tool','download'] as const;
const stockTypes = ['digital','unlimited','limited','unavailable'] as const;
const types = ['digital','license','subscription','service'] as const;
const productInput = z.strictObject({
  slug, name: z.string().trim().min(2).max(100), description: z.string().trim().min(12).max(1600),
  category: categoryFilter, entitlementKey: z.string().regex(/^[a-z0-9][a-z0-9_.:-]{1,99}$/),
  active: z.boolean().optional(), sku: z.string().trim().regex(/^[A-Za-z0-9_-]{2,48}$/).nullable().optional(),
  shortDescription: z.string().trim().max(240).nullable().optional(), icon: z.enum(icons).optional(),
  visible: z.boolean().optional(), productType: z.enum(types).optional(), stockType: z.enum(stockTypes).optional(),
  purchaseLimit: z.number().int().min(1).max(10000).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(12).refine(tags => new Set(tags).size === tags.length).optional()
});
const productColumns = {
  slug: 'slug', name: 'name', description: 'description', category: 'category', entitlementKey: 'entitlement_key', active: 'active',
  sku: 'sku', shortDescription: 'short_description', icon: 'icon', visible: 'visible', productType: 'product_type',
  stockType: 'stock_type', purchaseLimit: 'purchase_limit', tags: 'tags'
} as const;
type Changes = Partial<z.infer<typeof productInput>>;

function catalogMutation<T>(db: Database, request: FastifyRequest, action: (client: Query) => Promise<T>) {
  const identity = requirePermission(request, 'catalog:write', true);
  return db.transaction(async client => {
    await ensureAdminWrite(client, identity, 'catalog:write');
    return action(client);
  });
}
export const productSearch = z.strictObject({
  page: z.coerce.number().int().min(1).max(500).default(1), q: z.string().trim().max(100).optional(),
  category: categoryFilter.optional(), status: z.enum(['active','inactive','archived']).optional(),
  stockType: z.enum(stockTypes).optional(), sort: z.enum(['name','recent','stock']).default('recent')
});
const sorts = { name: 'name,id', recent: 'updated_at DESC,id', stock: 'stock_quantity,id' };

export async function listProducts(db: Query, filter: z.infer<typeof productSearch>) {
  const { rows } = await db.query(`SELECT id,slug,sku,name,category,active,visible,archived_at,stock_type,stock_quantity,updated_at FROM products
    WHERE ($1::text IS NULL OR strpos(lower(name||' '||slug||' '||coalesce(sku,'')),lower($1))>0)
    AND ($2::text IS NULL OR category=$2) AND ($3::text IS NULL OR stock_type=$3)
    AND ($4::text IS NULL OR $4='archived' AND archived_at IS NOT NULL
      OR $4 IN ('active','inactive') AND archived_at IS NULL AND active=($4='active'))
    ORDER BY ${sorts[filter.sort]} LIMIT 31 OFFSET $5`, [filter.q ?? null,filter.category ?? null,filter.stockType ?? null,filter.status ?? null,(filter.page-1)*30]);
  return { items: rows.slice(0,30), page: filter.page, more: rows.length > 30 && filter.page < 500 };
}

function missing(resource = 'Produto') {
  return new Problem(404, 'not_found', `${resource} não encontrado.`);
}

async function lockProduct(db: Query, id: string) {
  const row = await first<Record<string, unknown> & Stock>(db, 'SELECT * FROM products WHERE id=$1 FOR UPDATE', [id]);
  if (!row) throw missing();
  return row;
}

async function availableCategory(db: Query, slug: string) {
  if (!await first(db, 'SELECT slug FROM categories WHERE slug=$1 AND archived_at IS NULL FOR SHARE', [slug])) {
    throw new Problem(422, 'category_unavailable', 'Escolha uma categoria existente.');
  }
}

async function saveProduct(client: Query, request: FastifyRequest, input: Changes, id?: string) {
  const before = id ? await lockProduct(client,id) : undefined;
  if (before?.archived_at && input.active) throw new Problem(409,'product_archived','Produtos arquivados ficam fora do catálogo.');
  if (input.category) await availableCategory(client,input.category);
  const entries = Object.entries(productColumns).filter(([key]) => key in input);
  if (!entries.length) throw new Problem(422,'invalid_input','Selecione pelo menos um campo para alterar.');
  const values = entries.map(([key]) => input[key as keyof Changes]);
  const params = values.map((_,index) => `$${index+1}`);
  const after = id
    ? await first<{id: string}>(client, `UPDATE products SET ${entries.map(([,column],index) => `${column}=${params[index]}`).join(',')},
      updated_at=now() WHERE id=$${values.length+1} RETURNING *`, [...values,id])
    : await first<{id: string}>(client, `INSERT INTO products(${entries.map(([,column])=>column).join(',')}) VALUES(${params.join(',')}) RETURNING *`, values);
  if (!after) throw missing();
  await audit(client, request, id ? 'product.updated' : 'product.created', after.id, undefined, { type:'product', before, after });
  return { id: after.id, message: 'Produto salvo.' };
}

const priceInput = confirm.extend({
  interval: z.enum(intervals), amount: z.number().int().min(100).max(10000000),
  promotion: z.strictObject({ amount: z.number().int().min(100), startsAt:z.iso.datetime(), endsAt:z.iso.datetime() }).optional()
});
function validatedPromotion(value: z.infer<typeof priceInput>) {
  if (value.promotion && (value.promotion.amount >= value.amount || new Date(value.promotion.startsAt) >= new Date(value.promotion.endsAt))) {
    throw new Problem(422,'invalid_promotion','Use um valor promocional menor e informe o início antes do fim.');
  }
  return value.promotion;
}

export async function publishPrice(db: Database, request: FastifyRequest, productId: string, value: z.infer<typeof priceInput>) {
  const promotion = validatedPromotion(value);
  return catalogMutation(db, request, async client => {
    const product = await lockProduct(client, productId);
    if (product.archived_at) throw new Problem(409,'product_archived','O produto foi arquivado.');
    const before = await first(client, 'SELECT * FROM product_prices WHERE product_id=$1 AND interval=$2 AND active', [productId,value.interval]);
    await client.query('UPDATE product_prices SET active=false WHERE product_id=$1 AND interval=$2 AND active', [productId,value.interval]);
    const price = await first<{id: string}>(client, `INSERT INTO product_prices(product_id,amount,currency,interval,promotional_amount,promotion_starts_at,promotion_ends_at)
      VALUES($1,$2,'BRL',$3,$4,$5,$6) RETURNING *`, [productId,value.amount,value.interval,promotion?.amount ?? null,promotion?.startsAt ?? null,promotion?.endsAt ?? null]);
    if (!price) throw new Error('Falha ao persistir preço');
    await client.query('INSERT INTO product_price_history(product_id,price_id,actor_id,previous,current) VALUES($1,$2,$3,$4,$5)',
      [productId,price.id,request.identity!.userId,before ?? null,price]);
    await audit(client,request,'price.published',productId,undefined,{type:'product',before,after:price});
    return { id: price.id, message:'Novo preço publicado.' };
  });
}

async function productStatus(db: Query, request: FastifyRequest, ids: string[], status: 'active'|'inactive'|'archived') {
  for (const id of [...ids].sort()) {
    const before = await lockProduct(db,id);
    if (status !== 'archived' && before.archived_at) throw new Problem(409,'product_archived','O produto foi arquivado.');
    if (status === 'active') await availableCategory(db,String(before.category));
    await db.query(`UPDATE products SET active=$2,archived_at=CASE WHEN $3 THEN coalesce(archived_at,now()) ELSE archived_at END,
      updated_at=now() WHERE id=$1`, [id,status==='active',status==='archived']);
    await audit(db,request,status==='archived' ? 'product.archived' : 'product.status.changed',id,undefined,{
      type:'product',before:{ active: before.active, archived: !!before.archived_at },after:{status}
    });
  }
}

const imageInput = z.strictObject({
  image: z.string().min(12).max(2796204).regex(/^[a-zA-Z0-9+/]+={0,2}$/),
  alternative: z.string().trim().min(2).max(160), primary: z.boolean().default(false)
});

async function normalizeImage(base64: string) {
  const data = Buffer.from(base64, 'base64');
  const jpeg = data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  const png = data.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'));
  const webp = data.toString('ascii',0,4) === 'RIFF' && data.toString('ascii',8,12) === 'WEBP';
  const expected = jpeg ? 'jpeg' : png ? 'png' : webp ? 'webp' : '';
  if (!expected || data.length > 2097152) throw new Problem(422,'invalid_image','Envie uma imagem JPEG, PNG ou WebP de até 2 MB.');
  const { default: sharp } = await import('sharp');
  try {
    const input = sharp(data, { limitInputPixels: 12000000, failOn: 'warning' });
    const source = await input.metadata();
    if (source.format !== expected || !source.width || !source.height || source.width > 6000 || source.height > 6000 || (source.pages ?? 1) > 1) throw new Error('Image not supported');
    const result = await input.rotate().resize({ width:1600,height:1600,fit:'inside',withoutEnlargement:true }).webp({ quality:80 }).toBuffer({ resolveWithObject:true });
    if (result.data.length > 1000000) throw new Error('Image too large');
    return result;
  } catch {
    throw new Problem(422,'invalid_image','Não foi possível validar ou processar a imagem.');
  }
}

const categoryInput = z.strictObject({ slug: categoryFilter, name:z.string().trim().min(2).max(80),
  icon:z.enum(icons).default('box'), sortOrder:z.number().int().min(0).max(10000).default(0), active:z.boolean().default(true) });
const categoryParams = z.strictObject({ slug: categoryFilter });

export function adminCatalogRoutes(app: FastifyInstance, db: Database) {
  app.get('/api/v1/admin/products', request => {
    requirePermission(request,'catalog:write');
    return listProducts(db,schema(productSearch,request.query));
  });
  app.get('/api/v1/admin/products/:id', async request => {
    requirePermission(request,'catalog:write');
    const { id } = schema(idParam,request.params);
    const item = await first(db,'SELECT * FROM products WHERE id=$1',[id]);
    if (!item) throw missing();
    const prices = await db.query('SELECT * FROM product_prices WHERE product_id=$1 AND active ORDER BY interval',[id]);
    const images = await db.query('SELECT id,alternative,is_primary,width,height FROM product_images WHERE product_id=$1 ORDER BY is_primary DESC,created_at',[id]);
    return {...item,prices:prices.rows,images:images.rows};
  });
  for (const method of ['POST','PUT','PATCH'] as const) app.route({
    method,url:method === 'PATCH' ? '/api/v1/admin/products/:id' : '/api/v1/admin/products',
    handler:request => {
      requirePermission(request,'catalog:write',true);
      if (method === 'PUT') {
        const { id,...input } = schema(productInput.extend({id:uuid.optional()}),request.body);
        return catalogMutation(db, request, client=>saveProduct(client,request,input,id));
      }
      const id = method === 'PATCH' ? schema(idParam,request.params).id : undefined;
      const input = method === 'PATCH' ? schema(productInput.partial(),request.body) : schema(productInput,request.body);
      return catalogMutation(db, request, client=>saveProduct(client,request,input,id));
    }
  });
  app.post('/api/v1/admin/prices',request=>{
    requirePermission(request,'catalog:write',true);
    const {productId,...body}=schema(priceInput.extend({productId:uuid}),request.body);
    return publishPrice(db,request,productId,body);
  });
  app.patch('/api/v1/admin/products/:id/price',request=>{
    requirePermission(request,'catalog:write',true);
    return publishPrice(db,request,schema(idParam,request.params).id,schema(priceInput,request.body));
  });
  const status = z.enum(['active','inactive','archived']);
  app.patch('/api/v1/admin/products/:id/status',async request=>{
    requirePermission(request,'catalog:write',true);
    const { id } = schema(idParam,request.params);
    const input = schema(confirm.extend({status}),request.body);
    await catalogMutation(db, request, client=>productStatus(client,request,[id],input.status));
    return {message:'Disponibilidade atualizada.'};
  });
  app.delete('/api/v1/admin/products/:id',async request=>{
    requirePermission(request,'catalog:write',true);
    const {id}=schema(idParam,request.params);
    schema(confirm,request.body);
    await catalogMutation(db, request, client=>productStatus(client,request,[id],'archived'));
    return {message:'Produto arquivado.'};
  });
  app.post('/api/v1/admin/products/bulk-status',async request=>{
    requirePermission(request,'catalog:write',true);
    const input=schema(confirm.extend({ids:z.array(uuid).min(1).max(30).refine(ids=>new Set(ids).size===ids.length),status}),request.body);
    await catalogMutation(db, request, client=>productStatus(client,request,input.ids,input.status));
    return {message:'Produtos atualizados.'};
  });
  app.post('/api/v1/admin/products/:id/duplicate',async request=>{
    requirePermission(request,'catalog:write',true);
    const {id}=schema(idParam,request.params);
    const input=schema(z.strictObject({slug,name:z.string().trim().min(2).max(100)}),request.body);
    return catalogMutation(db, request, async client=>{
      const source=await lockProduct(client,id);
      await availableCategory(client,String(source.category));
      const copy=await first<{id:string}>(client,`INSERT INTO products(slug,name,description,short_description,category,entitlement_key,icon,
        product_type,stock_type,purchase_limit,tags,visible)
        SELECT $2,$3,description,short_description,category,entitlement_key,icon,product_type,stock_type,purchase_limit,tags,false
        FROM products WHERE id=$1 RETURNING id`,[id,input.slug,input.name]);
      if(!copy)throw missing();
      await client.query(`INSERT INTO product_prices(product_id,amount,currency,interval)
        SELECT $2,amount,currency,interval FROM product_prices WHERE product_id=$1 AND active`,[id,copy.id]);
      await client.query(`INSERT INTO product_images(product_id,content,alternative,width,height,is_primary)
        SELECT $2,content,alternative,width,height,is_primary FROM product_images WHERE product_id=$1`,[id,copy.id]);
      await audit(client,request,'product.duplicated',copy.id,undefined,{type:'product',after:{sourceId:id,slug:input.slug}});
      return {id:copy.id,message:'Rascunho criado.'};
    });
  });
  app.post('/api/v1/admin/products/:id/inventory-adjustments', async request=>{
    requirePermission(request,'catalog:write',true);
    const {id}=schema(idParam,request.params);
    const input=schema(confirm.extend({delta:z.number().int().min(-1000000).max(1000000).refine(delta=>delta!==0),reason:z.string().trim().min(3).max(220)}),request.body);
    return catalogMutation(db, request, async client=>{
      const row=await lockProduct(client,id);
      if(row.stock_type!=='limited'||row.archived_at)throw new Problem(409,'inventory_not_adjustable','Ajuste apenas produtos ativos ou em rascunho com estoque limitado.');
      const after=row.stock_quantity+input.delta;
      const reserved=await first<{quantity:number}>(client,`SELECT coalesce(sum(quantity),0)::int AS quantity FROM inventory_reservations WHERE product_id=$1 AND status='reserved'`,[id]);
      if(after<0||after+(reserved?.quantity??0)>1000000)throw new Problem(409,'inventory_out_of_range','O novo saldo não pode ser negativo ou exceder o limite.');
      await stockMovement(client,id,row.stock_quantity,after,input.reason,request.identity!.userId);
      await audit(client,request,'inventory.adjusted',id,undefined,{type:'product',before:{quantity:row.stock_quantity},after:{quantity:after,reason:input.reason}});
      return {quantity:after,message:'Estoque ajustado.'};
    });
  });
  app.get('/api/v1/admin/products/:id/history',async request=>{
    requirePermission(request,'catalog:write');
    const {id}=schema(idParam,request.params);
    if(!await first(db,'SELECT id FROM products WHERE id=$1',[id]))throw missing();
    const prices=await db.query('SELECT price_id,actor_id,previous,current,created_at FROM product_price_history WHERE product_id=$1 ORDER BY id DESC LIMIT 50',[id]);
    const inventory=await db.query('SELECT order_id,actor_id,previous,current,reason,created_at FROM inventory_movements WHERE product_id=$1 ORDER BY id DESC LIMIT 50',[id]);
    return {prices:prices.rows,inventory:inventory.rows};
  });
  app.post('/api/v1/admin/products/:id/images',{bodyLimit:2800000},async request=>{
    requirePermission(request,'catalog:write',true);
    const {id}=schema(idParam,request.params);
    const input=schema(imageInput,request.body);
    const image=await normalizeImage(input.image);
    return catalogMutation(db, request, async client=>{
      const product=await lockProduct(client,id);
      if(product.archived_at)throw new Problem(409,'product_archived','O produto foi arquivado.');
      const count=await first<{count:number}>(client,'SELECT count(*)::int AS count FROM product_images WHERE product_id=$1',[id]);
      if((count?.count??0)>=8)throw new Problem(409,'image_limit','Cada produto pode ter até oito imagens.');
      if(input.primary)await client.query('UPDATE product_images SET is_primary=false WHERE product_id=$1 AND is_primary',[id]);
      const saved=await first<{id:string}>(client,`INSERT INTO product_images(product_id,content,alternative,width,height,is_primary)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,[id,image.data,input.alternative,image.info.width,image.info.height,input.primary||!count?.count]);
      if(!saved)throw new Error('Falha ao persistir imagem');
      await audit(client,request,'product.image.created',id,undefined,{type:'product',after:{imageId:saved.id}});
      return {id:saved.id,message:'Imagem adicionada.'};
    });
  });
  app.delete('/api/v1/admin/products/:id/images/:imageId',async request=>{
    requirePermission(request,'catalog:write',true);
    const {id,imageId}=schema(idParam.extend({imageId:uuid}),request.params);
    schema(confirm,request.body);
    await catalogMutation(db, request, async client=>{
      await lockProduct(client,id);
      const removed=await first<{is_primary:boolean}>(client,'DELETE FROM product_images WHERE id=$1 AND product_id=$2 RETURNING is_primary',[imageId,id]);
      if(!removed)throw missing('Arquivo');
      if(removed.is_primary)await client.query(`UPDATE product_images SET is_primary=true WHERE id=(SELECT id FROM product_images WHERE product_id=$1 ORDER BY created_at,id LIMIT 1)`,[id]);
      await audit(client,request,'product.image.deleted',id,undefined,{type:'product',before:{imageId}});
    });
    return {message:'Imagem removida.'};
  });
  app.get('/api/v1/admin/categories',async request=>{
    requirePermission(request,'catalog:write');
    schema(z.strictObject({}),request.query);
    return (await db.query('SELECT * FROM categories ORDER BY sort_order,name,slug')).rows;
  });
  app.post('/api/v1/admin/categories',request=>{
    requirePermission(request,'catalog:write',true);
    const input=schema(categoryInput,request.body);
    return catalogMutation(db, request, async client=>{
      await client.query('INSERT INTO categories(slug,name,icon,sort_order,active) VALUES($1,$2,$3,$4,$5)',[input.slug,input.name,input.icon,input.sortOrder,input.active]);
      await audit(client,request,'category.created',input.slug,undefined,{type:'category',after:input});
      return {message:'Categoria criada.'};
    });
  });
  for(const method of ['PATCH','DELETE'] as const)app.route({
    method,url:'/api/v1/admin/categories/:slug',handler:async request=>{
      requirePermission(request,'catalog:write',true);
      const {slug}=schema(categoryParams,request.params);
      const input=method==='PATCH'?schema(categoryInput.omit({slug:true}).partial(),request.body):null;
      if(!input)schema(confirm,request.body);
      return catalogMutation(db, request, async client=>{
        const before=await first<{archived_at:Date|null}>(client,'SELECT * FROM categories WHERE slug=$1 FOR UPDATE',[slug]);
        if(!before)throw missing('Registro de categoria');
        if(before.archived_at && input)throw new Problem(409,'category_archived','A categoria está arquivada.');
        const after=input
          ?await first(client,`UPDATE categories SET name=coalesce($2,name),icon=coalesce($3,icon),sort_order=coalesce($4,sort_order),
            active=coalesce($5,active) WHERE slug=$1 RETURNING *`,[slug,input.name??null,input.icon??null,input.sortOrder??null,input.active??null])
          :await first(client,'UPDATE categories SET active=false,archived_at=coalesce(archived_at,now()) WHERE slug=$1 RETURNING *',[slug]);
        await audit(client,request,input?'category.updated':'category.archived',slug,undefined,{type:'category',before,after});
        return {message:'Categoria atualizada.'};
      });
    }
  });
}
