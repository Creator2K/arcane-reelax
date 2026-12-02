import { strict as assert } from 'node:assert';
import { randomInt, randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { pool } from '../src/db/client.js';
import { handleError } from '../src/util/errors.js';

// Only disposable fixture rows are created; this script never truncates tables.
assert.equal((await pool.query('select current_database() name')).rows[0].name,
  'reelax_jury_test_20261130', 'Refusing to create market fixtures outside the dedicated test database');
process.env.NODE_ENV = 'test';
const { registerMarketRoutes } = await import('../src/routes/market.js');
const app = Fastify();
await app.register(cookie);
app.setErrorHandler((error, _request, reply) => {
  const handled = handleError(error);
  reply.code(handled.status).send(handled.body);
});
await registerMarketRoutes(app);
await app.ready();

type Fixture = { id: string; accountId: string; cookie: string };
type AssetType = 'gear' | 'fish' | 'item';
type OrderFixture = { id: string; ownerId: string; assetType: AssetType; side: string; status: string };
const runId = randomUUID();
const accountIds: string[] = [];
const playerIds: string[] = [];
const gearIds: string[] = [];
const orders: OrderFixture[] = [];
const templateId = `filter-ring-${runId}`;
const biomeId = `mf${runId.slice(0, 12)}`;
const fishId = `filter-fish-${runId}`;
let orderSequence = 0;
const check = (test: string) => console.log(JSON.stringify({ test }));
const statuses = ['active', 'filled', 'completed', 'cancelled', 'expired'];

async function fixture(label: string): Promise<Fixture> {
  const accountId = randomUUID(), id = randomUUID(), sessionId = randomUUID();
  // Track identifiers before dependent inserts, so failed setup is cleaned too.
  accountIds.push(accountId);
  playerIds.push(id);
  await pool.query(`insert into accounts(id,email,password_hash) values($1,$2,'test-disabled')`,
    [accountId, `market-filter-${label}-${runId}@example.invalid`]);
  await pool.query(`insert into players(id,account_id,public_id,nickname,gold,current_biome_id)
    values($1,$2,$3,$4,1000000000,$5)`,
  [id, accountId, -randomInt(1, 2147483647), `filter ${label}`, biomeId]);
  await pool.query(`insert into sessions(id,account_id,expires_at) values($1,$2,now()+interval '1 day')`,
    [sessionId, accountId]);
  await pool.query('insert into player_stats(player_id) values($1)', [id]);
  return { id, accountId, cookie: `arcane-reelax-session=${sessionId}` };
}

async function gear(owner: Fixture, label: string): Promise<string> {
  const id = randomUUID();
  gearIds.push(id);
  await pool.query(`insert into gear_items(id,owner_id,template_id,name,slot,rarity,quality,
    quality_stars,upgrade_level,is_market_listed,base_stats)
    values($1,$2,$3,$4,'ring','exotic',87,4,2,true,'{"strength":10}')`,
  [id, owner.id, templateId, label]);
  return id;
}

async function order(owner: Fixture, assetType: AssetType, side: string, status: string,
  gearId?: string): Promise<OrderFixture> {
  const id = randomUUID();
  const initial = assetType === 'gear' ? 1 : 3;
  const remaining = ['filled', 'completed'].includes(status) ? 0 : initial;
  const createdAt = new Date(Date.UTC(2026, 10, 29, 0, 0, orderSequence++));
  await pool.query(`insert into market_orders(id,owner_id,asset_type,side,status,limit_unit_price,
    initial_quantity,remaining_quantity,fee_basis_points,gear_id,fish_id,item_type,
    created_at,updated_at,expires_at,filled_at,cancelled_at)
    values($1,$2,$3,$4,$5,20000000,$6,$7,500,$8,$9,$10,$11,$11,$12,$13,$14)`,
  [id, owner.id, assetType, side, status, initial, remaining,
    gearId ?? null, assetType === 'fish' ? fishId : null, assetType === 'item' ? 'furnace_carbon' : null,
    createdAt, new Date(Date.now() + 86400000), status === 'filled' ? createdAt : null,
    status === 'cancelled' ? createdAt : null]);
  const record = { id, ownerId: owner.id, assetType, side, status };
  orders.push(record);
  return record;
}

async function list(owner: Fixture, query: Record<string, string> = {}) {
  const response = await app.inject({ method: 'GET',
    url: `/api/market/me/orders?${new URLSearchParams({ limit: '50', ...query })}`,
    headers: { cookie: owner.cookie } });
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
}

function expected(owner: Fixture, query: Record<string, string>) {
  const status = query.status ?? 'active';
  return orders.filter(row => row.ownerId === owner.id
    && (!query.assetType || row.assetType === query.assetType)
    && (!query.side || row.side === query.side)
    && (status === 'closed' ? row.status !== 'active'
      : ['filled', 'completed'].includes(status) ? ['filled', 'completed'].includes(row.status)
        : row.status === status));
}

async function assertList(owner: Fixture, query: Record<string, string>) {
  const result = await list(owner, query);
  assert.deepEqual(result.orders.map((row: any) => row.id).sort(),
    expected(owner, query).map(row => row.id).sort(), JSON.stringify(query));
  assert.equal(result.nextCursor, null);
  for (const row of result.orders) {
    assert.equal(row.isOwnOrder, true);
    assert.equal(row.asset.type, row.assetType, 'Every historical order must remain renderable');
    assert.ok(row.status !== 'completed', 'Legacy completed must be normalized for the existing UI');
    if (query.status === 'filled') assert.equal(row.status, 'filled');
    if (query.status === 'closed') assert.ok(['filled', 'cancelled', 'expired'].includes(row.status));
  }
  return result;
}

try {
  const whitelist = (await pool.query(`select value from global_settings where key='security.qqWhitelist'`)).rows[0]?.value;
  assert.equal(whitelist?.enabled, false,
    'The isolated database must have the QQ whitelist disabled before purchase regression (no global configuration is changed)');
  await pool.query(`insert into biomes(id,name,theme) values($1,'Market filter fixture','test')`, [biomeId]);
  await pool.query(`insert into fish(id,name,biome_id,rarity,sell_price) values($1,'Filter fish',$2,'common',10)`, [fishId, biomeId]);
  await pool.query(`insert into gear_templates(id,name,slot) values($1,'Market filter ring','ring')`, [templateId]);
  const seller = await fixture('seller'), buyer = await fixture('buyer');
  for (const owner of [seller, buyer]) {
    for (const assetType of ['gear', 'fish', 'item'] as AssetType[]) {
      for (const side of assetType === 'gear' ? ['sell'] : ['buy', 'sell']) {
        for (const status of statuses) {
          await order(owner, assetType, side, status,
            assetType === 'gear' ? await gear(owner, `筛选装备 ${status}`) : undefined);
        }
      }
    }
  }
  const missingGear = await gear(seller, '已销毁的历史装备');
  const missingOrder = await order(seller, 'gear', 'sell', 'cancelled', missingGear);
  await pool.query('delete from gear_items where id=$1', [missingGear]);

  const unauthenticated = await app.inject({ method: 'GET', url: '/api/market/me/orders?status=closed' });
  assert.equal(unauthenticated.statusCode, 401);
  const invalid = await app.inject({ method: 'GET', url: '/api/market/me/orders?status=invalid',
    headers: { cookie: seller.cookie } });
  assert.equal(invalid.statusCode, 400);
  for (const owner of [seller, buyer]) {
    await assertList(owner, {});
    for (const status of ['active', 'closed', 'filled', 'cancelled', 'expired']) {
      await assertList(owner, { status });
      for (const assetType of ['gear', 'fish', 'item']) {
        await assertList(owner, { assetType, status });
        for (const side of ['buy', 'sell']) await assertList(owner, { assetType, status, side });
      }
    }
  }
  check('default/active/closed/filled/cancelled/expired obey asset, side and owner filters; legacy completed is included in filled');
  const missingResult = await list(seller, { assetType: 'gear', status: 'cancelled' });
  const unavailable = missingResult.orders.find((row: any) => row.id === missingOrder.id);
  assert.equal(unavailable.asset.type, 'gear');
  assert.equal(typeof unavailable.asset.gear.name, 'string');
  assert.ok(unavailable.asset.gear.name.length);
  check('destroyed equipment has a renderable historical order instead of a null asset');

  const seen = new Set<string>();
  let cursor: string | null = null;
  let pages = 0;
  do {
    const page = await list(seller, { assetType: 'gear', status: 'closed', limit: '2', ...(cursor ? { cursor } : {}) });
    assert.ok(page.orders.length <= 2);
    for (const row of page.orders) {
      assert.ok(!seen.has(row.id), 'Filtered pagination must not duplicate orders');
      seen.add(row.id);
      assert.ok(['filled', 'cancelled', 'expired'].includes(row.status));
    }
    cursor = page.nextCursor;
    assert.ok(++pages < 10, 'Filtered pagination must terminate');
  } while (cursor);
  assert.deepEqual([...seen].sort(), expected(seller, { assetType: 'gear', status: 'closed' }).map(row => row.id).sort());
  check('closed equipment pagination contains all matching orders exactly once');

  const purchaseGear = await gear(seller, '新成交筛选装备');
  const purchaseOrder = await order(seller, 'gear', 'sell', 'active', purchaseGear);
  const purchase = await app.inject({ method: 'POST', url: `/api/market/orders/${purchaseOrder.id}/purchase`,
    payload: { quantity: 1 }, headers: { cookie: buyer.cookie } });
  assert.equal(purchase.statusCode, 200, purchase.body);
  assert.equal(purchase.json().order.status, 'filled');
  assert.equal(purchase.json().order.remainingQuantity, 0);
  assert.ok(purchase.json().order.filledAt);
  const stored = (await pool.query('select status,remaining_quantity,filled_at,gross_filled,fee_charged from market_orders where id=$1', [purchaseOrder.id])).rows[0];
  assert.equal(stored.status, 'filled');
  assert.equal(Number(stored.remaining_quantity), 0);
  assert.ok(stored.filled_at);
  assert.equal(Number(stored.gross_filled), 20000000);
  assert.equal(Number(stored.fee_charged), 1000000);
  purchaseOrder.status = 'filled';
  await assertList(seller, { assetType: 'gear', status: 'filled' });
  const active = await list(seller, { assetType: 'gear' });
  assert.ok(!active.orders.some((row: any) => row.id === purchaseOrder.id));
  check('a real equipment purchase immediately leaves active orders and enters filled history with zero remaining and a filled time');
  await pool.query("update gear_items set name='后来改名',rarity='common',quality=1,upgrade_level=10 where id=$1", [purchaseGear]);
  for (const destroyed of [false, true]) {
    if (destroyed) await pool.query('delete from gear_items where id=$1', [purchaseGear]);
    const history = await list(seller, { assetType: 'gear', status: 'filled' });
    const historicalGear = history.orders.find((row: any) => row.id === purchaseOrder.id).asset.gear;
    assert.equal(historicalGear.name, '新成交筛选装备');
    assert.equal(historicalGear.rarity, 'exotic');
    assert.equal(historicalGear.quality, 87);
    assert.equal(historicalGear.upgradeLevel, 2);
    assert.equal(typeof historicalGear.effectiveStats.strength, 'number');
    const trades = await app.inject({ method: 'GET', url: '/api/market/me/trades?assetType=gear&onlyMine=1',
      headers: { cookie: buyer.cookie } });
    assert.equal(trades.statusCode, 200, trades.body);
    assert.equal(trades.json().trades.find((row: any) => row.asset.gear.id === purchaseGear).asset.gear.name, '新成交筛选装备');
  }
  check('order and trade history retain snapshot name, rarity and quality after renaming and destruction');
  console.log(JSON.stringify({ passed: true, fixtures: orders.length, pages }));
} finally {
  await app.close();
  // IDs are unique to this run. Explicit cleanup precedes account cascades because
  // market tables deliberately retain player references without ON DELETE CASCADE.
  if (playerIds.length) {
    await pool.query('delete from market_trades where seller_id=any($1::uuid[]) or buyer_id=any($1::uuid[])', [playerIds]);
    await pool.query('delete from market_orders where owner_id=any($1::uuid[])', [playerIds]);
    await pool.query('delete from gear_items where owner_id=any($1::uuid[]) or id=any($2::uuid[])', [playerIds, gearIds]);
  }
  if (accountIds.length) await pool.query('delete from accounts where id=any($1::uuid[])', [accountIds]);
  await pool.query('delete from gear_templates where id=$1', [templateId]);
  await pool.query('delete from fish where id=$1', [fishId]);
  await pool.query('delete from biomes where id=$1', [biomeId]);
  await pool.end();
}
