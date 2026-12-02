import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { eq, and } from 'drizzle-orm';
dotenv.config({path:'/opt/reelax/app/.env',quiet:true});
const url = new URL(process.env.DATABASE_URL);
url.pathname = '/reelax_security_inventory_20261130';
process.env.DATABASE_URL = url.href;
process.env.NODE_ENV = 'test';
assert.match(new URL(process.env.DATABASE_URL).pathname,/^\/reelax_security_inventory_/);
const { db, pool } = await import('../src/db/client.ts');
const schema = await import('../src/db/schema.ts');
const { registerInventoryRoutes, gearValue, upgradeCost } = await import('../src/routes/inventory.ts');
const { handleError } = await import('../src/util/errors.ts');
const app = Fastify({logger:false});
let passed = 0;
const accountId=randomUUID(), playerId=randomUUID(), sessionId=randomUUID();
const cookieHeader=`arcane-reelax-session=${sessionId}`;
const playerRow=async()=> (await db.select().from(schema.players).where(eq(schema.players.id,playerId)))[0];
const gearRow=async(id)=> (await db.select().from(schema.gearItems).where(eq(schema.gearItems.id,id)))[0];
const chestRow=async()=> (await db.select().from(schema.playerChests).where(and(eq(schema.playerChests.playerId,playerId),eq(schema.playerChests.chestId,'security_test_chest'))))[0];
const req=async(url,payload={},authenticated=true)=>{
 const r=await app.inject({method:'POST',url,payload,headers:authenticated?{cookie:cookieHeader}:{}});
 return {status:r.statusCode,body:r.json()};
};
const parallel=(n,f)=>Promise.all(Array.from({length:n},(_,i)=>f(i)));
async function check(name,fn){await fn();passed++;console.log('PASS '+name);}
async function setPlayer(values){await db.update(schema.players).set(values).where(eq(schema.players.id,playerId));}
async function insertGear(extra={}){
 const id=randomUUID();await db.insert(schema.gearItems).values({id,ownerId:playerId,templateId:'river_circlet',name:'Security fixture',slot:'head',rarity:'legendary',quality:50,baseStats:{strength:10},...extra});return id;
}
try {
 assert.equal((await db.select().from(schema.accounts)).length,0,'Isolated test database must contain no real accounts');
 await db.insert(schema.accounts).values({id:accountId,email:'security-inventory@example.invalid',passwordHash:'unused-test-password'});
 await db.insert(schema.players).values({id:playerId,accountId,publicId:900000123,nickname:'Security Fixture'});
 await db.insert(schema.sessions).values({id:sessionId,accountId,expiresAt:new Date(Date.now()+86400000)});
 await db.insert(schema.biomes).values({id:'b_001',name:'Fixture',theme:'test'});
 await db.insert(schema.fish).values([{id:'security_normal',name:'Normal',biomeId:'b_001',rarity:'common',sellPrice:100},{id:'security_titan',name:'Titan',biomeId:'b_001',rarity:'exotic',sellPrice:100}]);
 await db.insert(schema.gearTemplates).values([{id:'river_circlet',name:'Fixture',slot:'head',maxRarityIndex:8},{id:'angler_coat',name:'Fixture Coat',slot:'chest',maxRarityIndex:8},{id:'magic_stone',name:'Fixture Stone',slot:'magic_stone',maxRarityIndex:8}]);
 await db.insert(schema.chests).values({id:'security_test_chest',name:'Fixture Chest',price:100,paymentOptions:[{currency:'gold',unitPrice:100,dailyLimit:2}],rarityChances:[{rarity:'common',chancePermille:1000}]});
 await app.register(cookie);
 app.setErrorHandler((error,_req,reply)=>{const out=handleError(error);reply.code(out.status).send(out.body);});
 await registerInventoryRoutes(app);await app.ready();
 await check('inventory mutation authentication',async()=>{
  const r=await req('/api/inventory/fish/sell',{items:[{fishId:'security_normal',quantity:1}]},false);assert.equal(r.status,401);
 });
 await check('12 concurrent fish sells credit exactly one inventory quantity',async()=>{
  await setPlayer({gold:0,npcFishSoldQuantity:0,npcFishSoldGold:0});
  await db.insert(schema.playerInventoryFish).values({playerId,fishId:'security_normal',quantity:10,totalCaught:10});
  const r=await parallel(12,()=>req('/api/inventory/fish/sell',{items:[{fishId:'security_normal',quantity:10}]}));
  assert.equal(r.filter(x=>x.status===200).length,1,JSON.stringify(r));
  assert.equal((await playerRow()).gold,1000);assert.equal((await playerRow()).npcFishSoldQuantity,10);
  const [row]=await db.select().from(schema.playerInventoryFish).where(and(eq(schema.playerInventoryFish.playerId,playerId),eq(schema.playerInventoryFish.fishId,'security_normal')));assert.equal(row.quantity,0);
 });
 await check('12 concurrent titan sells cannot duplicate a value tier',async()=>{
  await setPlayer({gold:0});
  await db.insert(schema.playerInventoryFish).values({playerId,fishId:'security_titan',quantity:1,totalCaught:1});
  await db.insert(schema.playerInventoryFishTitanValues).values({playerId,fishId:'security_titan',titanMultiplierUnits:2000,quantity:1});
  const r=await parallel(12,()=>req('/api/inventory/fish/sell',{items:[{fishId:'security_titan',quantity:1}]}));
  assert.equal(r.filter(x=>x.status===200).length,1,JSON.stringify(r));
  const accepted=r.find(x=>x.status===200);assert.equal((await playerRow()).gold,accepted.body.goldEarned);assert.ok(accepted.body.goldEarned>0);
  assert.equal((await db.select().from(schema.playerInventoryFishTitanValues).where(eq(schema.playerInventoryFishTitanValues.playerId,playerId))).length,0);
 });
 await check('12 concurrent gear sells reward one successful deletion',async()=>{
  await setPlayer({gold:0});const id=await insertGear();const expected=gearValue(await gearRow(id));
  const r=await parallel(12,()=>req('/api/inventory/gear/sell',{gearIds:[id]}));
  assert.equal(r.reduce((n,x)=>n+(x.body.goldEarned??0),0),expected,JSON.stringify(r));
  assert.equal((await playerRow()).gold,expected);assert.equal(await gearRow(id),undefined);
 });
 await check('sell, salvage and dismantle contend for one gear ownership',async()=>{
  await setPlayer({gold:0,relics:0});const id=await insertGear();
  const r=await Promise.all([req('/api/inventory/gear/sell',{gearIds:[id]}),req(`/api/inventory/gear/${id}/salvage`),req('/api/inventory/gear/dismantle',{gearIds:[id]})]);
  const rewards=r.filter(x=>(x.body.soldCount??x.body.dismantledCount??(x.body.relicsGained?1:0))>0);
  assert.equal(rewards.length,1,JSON.stringify(r));assert.equal(await gearRow(id),undefined);
 });
 await check('12 concurrent chest opens consume once and generate one gear',async()=>{
  await db.insert(schema.playerChests).values({playerId,chestId:'security_test_chest',quantity:1});
  const before=(await db.select().from(schema.gearItems)).length;
  const r=await parallel(12,()=>req('/api/chests/security_test_chest/open',{quantity:1}));
  assert.equal(r.filter(x=>x.status===200).length,1,JSON.stringify(r));assert.equal((await chestRow()).quantity,0);assert.equal((await chestRow()).openedCount,1);
  assert.equal((await db.select().from(schema.gearItems)).length,before+1);
 });
 await check('12 chest purchases with one price balance cannot overspend',async()=>{
  await setPlayer({gold:100});await db.update(schema.playerChests).set({quantity:0,purchasedToday:0,lastPurchaseDate:null}).where(eq(schema.playerChests.playerId,playerId));
  const r=await parallel(12,()=>req('/api/chests/security_test_chest/purchase',{quantity:1,paymentCurrency:'gold'}));
  assert.equal(r.filter(x=>x.status===200).length,1,JSON.stringify(r));assert.equal((await playerRow()).gold,0);assert.equal((await chestRow()).quantity,1);
 });
 await check('12 chest purchases respect the daily limit after lock',async()=>{
  await setPlayer({gold:10000});await db.update(schema.playerChests).set({quantity:0,purchasedToday:0,lastPurchaseDate:null}).where(eq(schema.playerChests.playerId,playerId));
  const r=await parallel(12,()=>req('/api/chests/security_test_chest/purchase',{quantity:1,paymentCurrency:'gold'}));
  assert.equal(r.filter(x=>x.status===200).length,2,JSON.stringify(r));assert.equal((await chestRow()).quantity,2);assert.equal((await playerRow()).gold,9800);
 });
 await check('both upgrade aliases serialize balance and current level',async()=>{
  const id=await insertGear({rarity:'common'});const price=upgradeCost(await gearRow(id)).gold;await setPlayer({gold:price,totalGearUpgrades:0});
  const r=await parallel(12,(i)=>req(i%2?`/api/gear/${id}/upgrade`:`/api/inventory/gear/${id}/upgrade`));
  assert.equal(r.filter(x=>x.status===200).length,1,JSON.stringify(r));assert.equal((await gearRow(id)).upgradeLevel,1);assert.equal((await playerRow()).gold,0);assert.equal((await playerRow()).totalGearUpgrades,1);
 });
 await check('listed gear cannot be sold, salvaged, upgraded, rerolled, equipped',async()=>{
  const id=await insertGear({isMarketListed:true});await setPlayer({gold:10000000,relics:10000});
  for(const url of [`/api/gear/${id}/upgrade`,`/api/inventory/gear/${id}/upgrade`,`/api/inventory/gear/${id}/salvage`,`/api/inventory/gear/${id}/reroll`,`/api/gear/${id}/equip`]){
   const r=await req(url);assert.notEqual(r.status,200,JSON.stringify({url,r}));
  }
  assert.ok(await gearRow(id));assert.equal((await playerRow()).gold,10000000);assert.equal((await playerRow()).relics,10000);
 });
 await check('same stone revision consumes cultivation items only once',async()=>{
  const id=await insertGear({templateId:'magic_stone',slot:'magic_stone',rarity:'exotic'});
  await db.insert(schema.globalSettings).values({key:`player-items:${playerId}`,value:{exotic_gear_crystal:100}}).onConflictDoUpdate({target:schema.globalSettings.key,set:{value:{exotic_gear_crystal:100}}});
  const r=await parallel(8,()=>req(`/api/gear/${id}/magic-stone`,{action:'open_slot',revision:0}));
  assert.equal(r.filter(x=>x.status===200).length,1,JSON.stringify(r));assert.equal((await gearRow(id)).cultivationRevision,1);assert.equal((await gearRow(id)).specialAffixes.length,1);
 });
 await check('fragment item-count aliases cannot bypass the actual reforge currency',async()=>{
  const id=await insertGear({rarity:'exotic'});await setPlayer({fragments:0});
  await db.insert(schema.globalSettings).values({key:`player-items:${playerId}`,value:{arcane_fragment:10000000}}).onConflictDoUpdate({target:schema.globalSettings.key,set:{value:{arcane_fragment:10000000}}});
  const r=await req(`/api/gear/${id}/reforge`,{kind:'slot'});assert.equal(r.body.error?.code,'INSUFFICIENT_FRAGMENTS',JSON.stringify(r));assert.equal((await playerRow()).fragments,0);
 });
 await check('concurrent limit-break cannot pass the 20 percent cap',async()=>{
  const id=await insertGear({rarity:'exotic',upgradeLevel:3,limitBreakPercent:19});await setPlayer({gold:100000000});
  await db.insert(schema.globalSettings).values({key:`player-items:${playerId}`,value:{legendary_gear_crystal:100,mythic_gear_crystal:100}}).onConflictDoUpdate({target:schema.globalSettings.key,set:{value:{legendary_gear_crystal:100,mythic_gear_crystal:100}}});
  const r=await parallel(12,()=>req(`/api/gear/${id}/limit-break`));assert.equal(r.filter(x=>x.status===200).length,1,JSON.stringify(r));assert.equal((await gearRow(id)).limitBreakPercent,20);assert.equal((await playerRow()).gold,95000000);
 });
 console.log(JSON.stringify({passed,database:'reelax_security_inventory_20261130',productionDataTouched:false}));
} finally {await app.close();await pool.end();}
