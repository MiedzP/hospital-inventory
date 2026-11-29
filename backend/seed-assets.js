// Adds made-up sample assets for demos. Run with: npm run seed:assets
// Does nothing if the asset register already has records.
const path = require('path');
const express = require('express');
const bodyParser = require('body-parser');
const { createEam } = require('./eam');

const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

// Some records are incomplete on purpose, so the data quality view has work to show.
const ASSETS = [
  ['PUMP-001', 'Infusion Pump', 'Clinical', 'ICU', '3', '301', 'SN-4411', 4, 8, 3200, 180, daysAgo(900), daysAgo(200)],
  ['PUMP-002', 'Infusion Pump', 'Clinical', 'ICU', '3', '302', 'SN-4412', 2, 8, 3200, 180, daysAgo(2600), daysAgo(160)],
  ['VENT-001', 'Ventilator', 'Clinical', 'ICU', '3', '305', 'SN-9001', 5, 10, 38000, 90, daysAgo(400), daysAgo(30)],
  ['BED-014', 'Electric Bed', 'Furniture', 'Emergency', '1', '112', 'SN-7730', 3, 12, 7500, 365, daysAgo(4100), daysAgo(100)],
  ['WCHR-007', 'Wheelchair', 'Mobility', 'Emergency', '1', null, null, 3, 5, 450, 365, daysAgo(700), null],
  ['MON-003', 'Patient Monitor', 'Clinical', 'Surgery', '2', '210', 'SN-4411', 4, 7, 5600, 180, daysAgo(1500), daysAgo(20)],
  ['STER-001', 'Sterilizer', 'Facilities', 'Surgery', '2', '201', 'SN-1200', null, 15, null, 30, null, null],
];
const FIELDS = ['tag', 'name', 'category', 'department', 'floor', 'room', 'serial_number', 'condition',
  'expected_life_years', 'replacement_cost', 'maintenance_interval_days', 'install_date', 'last_maintenance_date'];

async function main() {
  const eam = createEam(path.join(__dirname, 'inventory.db'));
  const app = express();
  app.use(bodyParser.json());
  app.use('/api', eam.router);
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api`;
  const post = async (route, body) => {
    const res = await fetch(url + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
  };
  try {
    if ((await (await fetch(`${url}/assets`)).json()).length) {
      console.log('Assets already exist, nothing added.');
      return;
    }
    const ids = {};
    for (const row of ASSETS) {
      const asset = Object.fromEntries(FIELDS.map((f, i) => [f, row[i]]));
      ids[asset.tag] = (await post('/assets', { ...asset, changed_by: 'Sample data' })).id;
    }
    await post('/work-orders', { asset_id: ids['PUMP-002'], type: 'Repair', priority: 'Urgent', description: 'Alarm sounds with no fault shown' });
    await post('/work-orders', { asset_id: ids['BED-014'], type: 'Inspection', description: 'Check side rail latch' });
    console.log(`Added ${ASSETS.length} sample assets and 2 work orders.`);
  } finally {
    server.close();
    await eam.close();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
