const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const bodyParser = require('body-parser');
const { createEam } = require('../eam');

const TODAY = '2026-11-29';
let dir, eam, server, url;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eam-'));
  eam = createEam(path.join(dir, 'test.db'), { today: () => TODAY });
  await eam.ready;
  const app = express();
  app.use(bodyParser.json());
  app.use('/api', eam.router);
  server = app.listen(0);
  url = `http://127.0.0.1:${server.address().port}/api`;
});

afterEach(async () => {
  server.close();
  await eam.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function call(method, route, body) {
  const res = await fetch(url + route, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  const json = res.headers.get('content-type')?.includes('json');
  return { status: res.status, body: json ? JSON.parse(text) : text };
}

const complete = {
  tag: 'PUMP-001', name: 'Infusion Pump', department: 'ICU', room: '301', serial_number: 'SN-1',
  condition: 4, expected_life_years: 8, replacement_cost: 3000, maintenance_interval_days: 180,
  install_date: '2024-01-10', last_maintenance_date: '2026-09-01',
};
const create = async (extra = {}) => (await call('POST', '/assets', { ...complete, ...extra })).body;
const assets = async () => (await call('GET', '/assets')).body;

test('creates assets and rejects bad or duplicate records', async () => {
  assert.strictEqual((await call('POST', '/assets', complete)).status, 201);
  assert.strictEqual((await call('POST', '/assets', { ...complete, tag: 'pump-001' })).status, 409);
  for (const bad of [{ tag: '' }, { condition: 9 }, { install_date: '2026-02-30' }, { status: 'Lost' }]) {
    assert.strictEqual((await call('POST', '/assets', { ...complete, tag: 'X', ...bad })).status, 400, JSON.stringify(bad));
  }
  assert.strictEqual((await assets()).length, 1);
});

test('records who changed what, and only real changes', async () => {
  const a = await create();
  await call('PUT', `/assets/${a.id}`, { room: '305', name: a.name, changed_by: 'Dana' });
  const history = (await call('GET', `/assets/${a.id}/history`)).body;
  assert.deepStrictEqual(history.map((h) => h.field), ['room', 'created']);
  assert.deepStrictEqual([history[0].old_value, history[0].new_value, history[0].changed_by], ['301', '305', 'Dana']);
});

test('a failed update saves nothing', async () => {
  await create();
  const b = await create({ tag: 'PUMP-002', serial_number: 'SN-2' });
  const res = await call('PUT', `/assets/${b.id}`, { tag: 'PUMP-001', room: '999' });
  assert.strictEqual(res.status, 409);
  assert.strictEqual((await assets())[1].room, '301');
});

test('asset stays under repair until every repair order closes', async () => {
  const a = await create();
  const open = () => call('POST', '/work-orders', { asset_id: a.id, type: 'Repair', description: 'Broken' });
  const first = (await open()).body.id;
  const second = (await open()).body.id;
  assert.strictEqual((await assets())[0].status, 'Under Repair');
  assert.strictEqual((await call('PUT', `/work-orders/${first}`, { status: 'Completed' })).status, 400);
  await call('PUT', `/work-orders/${first}`, { status: 'Completed', resolution: 'Replaced cable' });
  assert.strictEqual((await assets())[0].status, 'Under Repair');
  await call('PUT', `/work-orders/${second}`, { status: 'Cancelled' });
  assert.strictEqual((await assets())[0].status, 'In Service');
  assert.strictEqual((await call('PUT', `/work-orders/${first}`, { status: 'Open' })).status, 409);
});

test('completing preventive work resets the maintenance date', async () => {
  const a = await create({ last_maintenance_date: '2025-01-01' });
  let due = (await call('GET', '/eam/maintenance')).body;
  assert.strictEqual(due[0].state, 'Overdue');
  const { id } = (await call('POST', '/work-orders', { asset_id: a.id, type: 'Preventive', description: 'Service' })).body;
  await call('PUT', `/work-orders/${id}`, { status: 'Completed', resolution: 'Serviced' });
  assert.strictEqual((await assets())[0].last_maintenance_date, TODAY);
  due = (await call('GET', '/eam/maintenance')).body;
  assert.deepStrictEqual(due, []);
});

test('retired assets take no new work orders', async () => {
  const a = await create({ status: 'Retired' });
  const res = await call('POST', '/work-orders', { asset_id: a.id, type: 'Repair', description: 'x' });
  assert.strictEqual(res.status, 409);
});

test('replacement plan covers old and poor-condition assets and totals cost', async () => {
  await create(); // ends 2032, outside the five-year window
  await create({ tag: 'OLD', serial_number: 'SN-2', install_date: '2010-05-01' });
  await create({ tag: 'POOR', serial_number: 'SN-3', condition: 1, replacement_cost: null });
  await create({ tag: 'SOON', serial_number: 'SN-4', install_date: '2020-05-01' });
  const plan = (await call('GET', '/eam/replacement')).body;
  assert.deepStrictEqual(plan.assets.map((r) => [r.tag, r.replace_year]), [['OLD', 2026], ['POOR', 2026], ['SOON', 2028]]);
  assert.deepStrictEqual(plan.budget[0], { year: 2026, assets: 2, cost: 3000, missing_cost: 1 });
});

test('data quality finds gaps, duplicates and impossible values', async () => {
  await create();
  assert.strictEqual((await call('GET', '/eam/data-quality')).body.score, 100);
  await create({ tag: 'DUP', serial_number: 'sn-1', room: '', install_date: '2027-01-01' });
  const report = (await call('GET', '/eam/data-quality')).body;
  const found = report.issues.filter((i) => i.tag === 'DUP').map((i) => i.issue);
  for (const expected of ['Missing location (department or room)', 'Serial number used on more than one asset',
    'Install date is in the future', 'Maintained before it was installed']) {
    assert.ok(found.includes(expected), expected);
  }
  assert.strictEqual(report.score, 0);
});

test('CSV export neutralizes spreadsheet formulas', async () => {
  await create({ name: '=HYPERLINK("x")' });
  const res = await call('GET', '/assets/export.csv');
  assert.ok(res.body.includes(`"'=HYPERLINK(""x"")"`));
});
