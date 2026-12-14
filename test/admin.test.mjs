import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { randomUUID } from 'node:crypto';
import { TOTP, Secret } from 'otpauth';
import Stripe from 'stripe';
import sharp from 'sharp';
import { application } from '../dist/server.js';
import { digest, token } from '../dist/http.js';
import { account, fixedConfig, testDatabase } from './support.mjs';

const origin = fixedConfig.PUBLIC_ORIGIN;
const namespace = randomUUID().slice(0,8);
const slug = prefix => `${prefix}-${namespace}`;
let app, db, owner, admin, customer, target, other, productId, priceId;
const sessions = new Map();
const stripe = new Stripe(fixedConfig.STRIPE_SECRET_KEY);
const provider = {
  webhooks: stripe.webhooks,
  checkout: { sessions: {
    create: async input => {
      const total = input.line_items.reduce((sum,line)=>sum+line.price_data.unit_amount*line.quantity,0);
      const checkout = { id:`cs_test_${input.client_reference_id}`, status:'open', livemode:false, currency:'brl',
        url:`https://checkout.stripe.com/c/pay/${input.client_reference_id}`, mode:input.mode,
        client_reference_id:input.client_reference_id, metadata:input.metadata, amount_total:total, amount_subtotal:total };
      sessions.set(checkout.id,checkout);
      return checkout;
    },
    retrieve: async id => sessions.get(id)
  } }
};

function call(method,url,user,payload,headers = {}) {
  return app.inject({method,url,cookies:user?.cookies,payload,headers:{origin,...headers}});
}

before(async () => {
  db=await testDatabase();
  app=await application(fixedConfig,db,{stripe:provider});
  const roles=[['owner','SUPER_ADMIN',true],['operator','ADMIN',true],['customer','CUSTOMER',false],['target','CUSTOMER',false],['other','CUSTOMER',false]];
  [owner,admin,customer,target,other]=await Promise.all(roles.map(([label,role,mfa])=>account(db,slug(label),{role,mfa})));
});

after(async () => {
  await app?.close();
  await db?.close();
});

test('public registration, idle cutoff, isolated accounts and one-use recovery', async () => {
  const password='test-long-password-only';
  const email=`${slug('register')}@example.test`;
  assert.equal((await call('POST','/api/v1/auth/register',null,{email,password,role:'SUPER_ADMIN'})).statusCode,422);
  assert.equal((await call('POST','/api/v1/auth/register',null,{email,password,name:'Conta de teste'})).statusCode,202);
  const entry=(await db.query('SELECT u.password_hash,r.role FROM users u JOIN user_roles r ON r.user_id=u.id WHERE email=$1',[email])).rows[0];
  assert.equal(entry.role,'CUSTOMER');
  assert.match(entry.password_hash,/^\$argon2id\$/);
  assert.notEqual(entry.password_hash,password);
  assert.equal((await call('GET','/api/v1/auth/me',{cookies:{vr_session:token()}})).statusCode,401);
  const idle=await account(db,slug('idle'));
  await db.query("UPDATE sessions SET last_seen_at=now()-interval '31 minutes' WHERE id=$1",[idle.session]);
  assert.equal((await call('GET','/api/v1/auth/me',idle)).statusCode,401);
  assert.equal((await call('PATCH','/api/v1/account/profile',customer,{name:'Nome de teste',role:'ADMIN'})).statusCode,422);
  assert.equal((await call('DELETE',`/api/v1/auth/sessions/${other.session}`,customer)).statusCode,404);
  const reset=token();
  await db.query("INSERT INTO account_tokens(token_hash,user_id,purpose,expires_at) VALUES($1,$2,'reset',now()+interval '20 minutes')",[digest(reset),other.id]);
  assert.equal((await call('POST','/api/v1/auth/reset-password',null,{token:reset,password})).statusCode,200);
  assert.equal((await call('POST','/api/v1/auth/reset-password',null,{token:reset,password})).json().error.code,'token_expired');
  assert.equal((await call('GET','/api/v1/auth/me',other)).statusCode,401);
  const login=await call('POST','/api/v1/auth/login',null,{email:other.email,password});
  assert.equal(login.statusCode,200,login.payload);
  other.cookies={vr_session:login.cookies[0].value};
});

test('permissions, server-side MFA enrollment, last owner and immediate session revocation', async () => {
  assert.equal((await call('GET','/api/v1/admin/products',customer)).statusCode,403);
  assert.equal((await call('GET','/api/v1/admin/users',admin)).statusCode,403);
  assert.equal((await call('PATCH',`/api/v1/admin/users/${admin.id}/role`,admin,{role:'SUPER_ADMIN',confirm:true})).statusCode,403);
  assert.equal((await call('PATCH',`/api/v1/admin/users/${owner.id}/role`,owner,{role:'CUSTOMER',confirm:true})).json().error.code,'last_super_admin');
  assert.equal((await call('PATCH',`/api/v1/admin/users/${owner.id}/status`,owner,{status:'suspended',confirm:true})).json().error.code,'last_super_admin');
  assert.equal((await call('PATCH',`/api/v1/admin/users/${target.id}/role`,owner,{role:'ADMIN',confirm:true})).json().error.code,'admin_enrollment_required');
  const setup=await call('POST','/api/v1/account/mfa/setup',target,{password:target.password});
  assert.equal(setup.statusCode,200,setup.payload);
  const generator=new TOTP({secret:Secret.fromBase32(setup.json().secret)});
  const code=generator.generate();
  const enrolled=await call('POST','/api/v1/account/mfa/confirm',target,{password:target.password,code});
  assert.equal(enrolled.statusCode,200,enrolled.payload);
  target.cookies={vr_session:enrolled.cookies[0].value};
  const repeated=await call('POST','/api/v1/auth/mfa/verify',target,{password:target.password,code});
  assert.equal(repeated.json().error.code,'invalid_otp');
  assert.equal((await call('GET','/api/v1/auth/me',target)).statusCode,200);
  const promoted=await call('PATCH',`/api/v1/admin/users/${target.id}/role`,owner,{role:'ADMIN',confirm:true});
  assert.equal(promoted.statusCode,200,promoted.payload);
  assert.equal((await call('GET','/api/v1/auth/me',target)).statusCode,401);
  const mfaRequired=await call('POST','/api/v1/auth/login',null,{email:target.email,password:target.password});
  assert.equal(mfaRequired.json().error.code,'otp_required');
  assert.equal((await call('PATCH',`/api/v1/admin/users/${target.id}/status`,owner,{status:'suspended',confirm:true})).statusCode,200);
  const blocked=await call('POST','/api/v1/auth/login',null,{email:target.email,password:target.password});
  assert.equal(blocked.json().error.code,'invalid_login');
  const record=await call('GET',`/api/v1/admin/users/${target.id}`,owner);
  assert.equal(record.statusCode,200);
  assert.doesNotMatch(record.payload,/password_hash|token_hash|encrypted_secret/);
  assert.ok(record.json().security.some(event=>event.action==='account.role.changed'));
  const metrics=(await call('GET','/api/v1/admin/metrics/summary',admin)).json();
  assert.equal(metrics.revenue,null);
  assert.equal(metrics.customers,null);
  assert.equal((await call('GET','/admin',owner)).statusCode,200);
  assert.equal((await call('POST','/api/v1/admin/users',admin,{email:`${slug('forbidden')}@example.test`,name:'Pessoa de teste',confirm:true})).statusCode,403);
  const invite=await call('POST','/api/v1/admin/users',owner,{email:`${slug('invited')}@example.test`,name:'Operador convidado',confirm:true});
  assert.equal(invite.statusCode,202,invite.payload);
  const inviteUser=await call('GET',`/api/v1/admin/users/${invite.json().id}`,owner);
  assert.equal(inviteUser.json().role,'CUSTOMER');
  assert.equal(inviteUser.json().verified_at,null);
});

test('category, product, price and stock writes validate inputs and create audit history', async () => {
  const category=slug('test-category');
  const createdCategory=await call('POST','/api/v1/admin/categories',admin,{slug:category,name:'Categoria de teste',icon:'download',sortOrder:4});
  assert.equal(createdCategory.statusCode,200,createdCategory.payload);
  const input={slug:slug('limited'),name:'Licença limitada',category,description:'Licença digital para compras concorrentes.',entitlementKey:'test.limited',active:true,stockType:'limited'};
  assert.equal((await call('POST','/api/v1/admin/products',admin,{...input,stockQuantity:5})).statusCode,422);
  assert.equal((await call('POST','/api/v1/admin/products',admin,input,{origin:'https://cross-site.example'})).json().error.code,'invalid_origin');
  const created=await call('POST','/api/v1/admin/products',admin,input);
  assert.equal(created.statusCode,200,created.payload);
  productId=created.json().id;
  const api=`/api/v1/admin/products/${productId}`;
  for(const amount of [99,100.5,10000001]) assert.equal((await call('PATCH',api+'/price',admin,{interval:'once',amount,confirm:true})).statusCode,422);
  assert.equal((await call('PATCH',api+'/price',admin,{interval:'once',amount:2500,confirm:true,promotion:{amount:2500,startsAt:new Date(0).toISOString(),endsAt:new Date().toISOString()}})).json().error.code,'invalid_promotion');
  const price=await call('PATCH',api+'/price',admin,{interval:'once',amount:2500,confirm:true});
  assert.equal(price.statusCode,200,price.payload);
  priceId=price.json().id;
  const adjust={delta:1,reason:'Saldo inicial de teste',confirm:true};
  assert.equal((await call('POST',api+'/inventory-adjustments',admin,{...adjust,delta:-1})).json().error.code,'inventory_out_of_range');
  assert.equal((await call('POST',api+'/inventory-adjustments',admin,adjust)).statusCode,200);
  assert.equal((await call('GET','/api/v1/categories')).json().find(row=>row.slug===category).name,'Categoria de teste');
  const audit=await call('GET','/api/v1/admin/audit-logs',owner);
  assert.ok(audit.json().some(row=>row.action==='inventory.adjusted'&&row.resource_id===productId&&row.before_values.quantity===0&&row.after_values.quantity===1));
  assert.equal((await call('GET','/api/v1/admin/audit-logs',admin)).statusCode,403);
});

test('uploads reject executable content, store only normalized raster and protect images after archive', async () => {
  const api=`/api/v1/admin/products/${productId}`;
  const svg=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
  const invalid=await call('POST',api+'/images',admin,{image:svg,alternative:'Arquivo de teste'});
  assert.equal(invalid.json().error.code,'invalid_image');
  const svgWithPngHeader=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),Buffer.from(svg,'base64')]);
  assert.equal((await call('POST',api+'/images',admin,{image:svgWithPngHeader.toString('base64'),alternative:'Imagem falsa'})).statusCode,422);
  const data=await sharp({create:{width:30,height:30,channels:3,background:'#e53946'}}).png().toBuffer();
  const upload=await call('POST',api+'/images',admin,{image:data.toString('base64'),alternative:'Amostra de teste',primary:true});
  assert.equal(upload.statusCode,200,upload.payload);
  const image=await call('GET',`/media/${upload.json().id}`);
  assert.equal(image.statusCode,200,image.payload);
  assert.equal(image.headers['content-type'],'image/webp');
  assert.equal((await sharp(image.rawPayload).metadata()).format,'webp');
  const draft=await call('POST',api+'/duplicate',admin,{slug:slug('draft'),name:'Cópia de teste'});
  assert.equal(draft.statusCode,200,draft.payload);
  assert.equal((await call('GET','/api/v1/products/'+slug('draft'))).statusCode,404);
  assert.equal((await call('GET',`/admin/produtos/${draft.json().id}/preview`,admin)).statusCode,200);
  assert.equal((await call('DELETE',`/api/v1/admin/products/${draft.json().id}`,admin,{confirm:true})).statusCode,200);
  assert.equal((await db.query('SELECT archived_at FROM products WHERE id=$1',[draft.json().id])).rows[0].archived_at instanceof Date,true);
});

test('two simultaneous checkouts reserve the last item once and keep the order price', async () => {
  const payload={items:[{priceId,quantity:1}]};
  const results=await Promise.all([customer,other].map(user=>call('POST','/api/v1/checkout',user,payload,{'idempotency-key':randomUUID()})));
  assert.deepEqual(results.map(response=>response.statusCode).sort(),[200,409],results.map(response=>response.payload).join('\n'));
  assert.equal(results.find(response=>response.statusCode===409).json().error.code,'insufficient_stock');
  const {orderId}=results.find(response=>response.statusCode===200).json();
  assert.equal((await db.query('SELECT stock_quantity FROM products WHERE id=$1',[productId])).rows[0].stock_quantity,0);
  assert.equal((await db.query('SELECT status FROM inventory_reservations WHERE order_id=$1',[orderId])).rows[0].status,'reserved');
  const price=await call('PATCH',`/api/v1/admin/products/${productId}/price`,admin,{interval:'once',amount:3450,confirm:true});
  assert.equal(price.statusCode,200,price.payload);
  assert.equal((await db.query('SELECT unit_amount FROM order_items WHERE order_id=$1',[orderId])).rows[0].unit_amount,2500);
  assert.equal((await call('GET',`/api/v1/admin/products/${productId}/history`,admin)).json().inventory.length,2);
  const checkoutId=`cs_test_${orderId}`;
  sessions.get(checkoutId).status='expired';
  const event=JSON.stringify({id:`evt_${namespace}`,type:'checkout.session.expired',livemode:false,
    data:{object:{id:checkoutId,client_reference_id:orderId}}});
  const headers={'content-type':'application/json','stripe-signature':stripe.webhooks.generateTestHeaderString({payload:event,secret:fixedConfig.STRIPE_WEBHOOK_SECRET})};
  for(let i=0;i<2;i++)assert.equal((await call('POST','/api/v1/webhooks/stripe',null,event,headers)).statusCode,200);
  assert.equal((await db.query('SELECT status FROM inventory_reservations WHERE order_id=$1',[orderId])).rows[0].status,'released');
  assert.equal((await db.query('SELECT stock_quantity FROM products WHERE id=$1',[productId])).rows[0].stock_quantity,1);
  assert.equal((await call('GET',`/api/v1/admin/products/${productId}/history`,admin)).json().inventory.length,3);
});
