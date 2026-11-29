// Enterprise Asset Management (EAM): asset register, work orders,
// preventive maintenance, replacement planning and data quality checks.
const express = require('express');
const sqlite3 = require('sqlite3');

const ASSET_STATUSES = ['In Service', 'Under Repair', 'Out of Service', 'Retired'];
const ORDER_TYPES = ['Repair', 'Preventive', 'Inspection'];
const ORDER_STATUSES = ['Open', 'In Progress', 'Completed', 'Cancelled'];
const PRIORITIES = ['Urgent', 'High', 'Normal', 'Low'];
const DUE_SOON_DAYS = 30;

const TEXT_FIELDS = ['tag', 'name', 'category', 'department', 'floor', 'room', 'serial_number'];
const DATE_FIELDS = ['install_date', 'last_maintenance_date'];
// field -> [minimum, maximum, whole numbers only]
const NUMBER_FIELDS = {
  condition: [1, 5, true],
  expected_life_years: [1, 100, true],
  replacement_cost: [0, 1e9, false],
  maintenance_interval_days: [1, 3650, true],
};
const ASSET_FIELDS = [...TEXT_FIELDS, 'status', ...Object.keys(NUMBER_FIELDS), ...DATE_FIELDS];

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tag TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    category TEXT,
    department TEXT,
    floor TEXT,
    room TEXT,
    serial_number TEXT,
    status TEXT NOT NULL DEFAULT 'In Service',
    condition INTEGER,
    expected_life_years INTEGER,
    replacement_cost REAL,
    maintenance_interval_days INTEGER,
    install_date TEXT,
    last_maintenance_date TEXT,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS work_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    asset_id INTEGER NOT NULL REFERENCES assets(id),
    type TEXT NOT NULL,
    priority TEXT NOT NULL DEFAULT 'Normal',
    status TEXT NOT NULL DEFAULT 'Open',
    description TEXT NOT NULL,
    resolution TEXT,
    opened_at TEXT DEFAULT CURRENT_TIMESTAMP,
    closed_at TEXT
  );
  CREATE TABLE IF NOT EXISTS asset_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    asset_id INTEGER NOT NULL REFERENCES assets(id),
    field TEXT NOT NULL,
    old_value TEXT,
    new_value TEXT,
    changed_by TEXT,
    changed_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
`;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function openDatabase(dbPath) {
  const db = new sqlite3.Database(dbPath);
  db.configure('busyTimeout', 5000);
  const call = (method) => (sql, params = []) =>
    new Promise((resolve, reject) => {
      db[method](sql, params, function (err, result) {
        if (err) return reject(err);
        resolve(method === 'run' ? { id: this.lastID, changes: this.changes } : result);
      });
    });
  return {
    run: call('run'),
    get: call('get'),
    all: call('all'),
    exec: (sql) => new Promise((resolve, reject) => db.exec(sql, (e) => (e ? reject(e) : resolve()))),
    close: () => new Promise((resolve, reject) => db.close((e) => (e ? reject(e) : resolve()))),
  };
}

// ---------- dates ----------
const localToday = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD
const toDate = (iso) => new Date(`${iso}T00:00:00Z`);
const toIso = (date) => date.toISOString().slice(0, 10);
const isIsoDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(toDate(v).getTime()) && toIso(toDate(v)) === v;
const addDays = (iso, days) => {
  const d = toDate(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return toIso(d);
};

// ---------- validation ----------
// Returns only the fields present in the body. Blank values are stored as null.
function readAsset(body = {}) {
  const out = {};
  for (const field of ASSET_FIELDS) {
    if (!(field in body)) continue;
    let value = body[field];
    if (typeof value === 'string') value = value.trim();
    if (value === '' || value === undefined) value = null;
    if (value !== null) {
      if (field in NUMBER_FIELDS) {
        const [min, max, whole] = NUMBER_FIELDS[field];
        value = Number(value);
        if (!Number.isFinite(value) || value < min || value > max || (whole && !Number.isInteger(value))) {
          throw new HttpError(400, `${field} must be ${whole ? 'a whole number' : 'a number'} from ${min} to ${max}`);
        }
      } else {
        if (typeof value !== 'string') throw new HttpError(400, `${field} must be text`);
        if (DATE_FIELDS.includes(field) && !isIsoDate(value)) throw new HttpError(400, `${field} must be a real date (YYYY-MM-DD)`);
        if (field === 'status' && !ASSET_STATUSES.includes(value)) throw new HttpError(400, `status must be one of: ${ASSET_STATUSES.join(', ')}`);
      }
    }
    if (['tag', 'name', 'status'].includes(field) && value === null) throw new HttpError(400, `${field} is required`);
    out[field] = value;
  }
  return out;
}

// ---------- reports ----------
function maintenanceDue(assets, today) {
  const soon = addDays(today, DUE_SOON_DAYS);
  return assets
    .filter((a) => a.status !== 'Retired' && a.maintenance_interval_days)
    .map((a) => {
      const since = a.last_maintenance_date || a.install_date;
      // With no starting date the schedule can't be trusted, so it is flagged.
      const due_date = since ? addDays(since, a.maintenance_interval_days) : null;
      const state = !due_date ? 'No start date' : due_date < today ? 'Overdue' : due_date <= soon ? 'Due soon' : 'Scheduled';
      return { ...a, due_date, state };
    })
    .filter((a) => a.state !== 'Scheduled')
    .sort((a, b) => (a.due_date || '').localeCompare(b.due_date || ''));
}

function replacementPlan(assets, today) {
  const thisYear = Number(today.slice(0, 4));
  const rows = [];
  for (const a of assets) {
    if (a.status === 'Retired') continue;
    let endOfLife = null;
    if (a.install_date && a.expected_life_years) {
      endOfLife = Number(a.install_date.slice(0, 4)) + a.expected_life_years;
    }
    const poor = a.condition !== null && a.condition <= 2;
    let year = endOfLife === null ? null : Math.max(endOfLife, thisYear);
    if (poor) year = thisYear;
    if (year === null || year > thisYear + 4) continue;
    const reasons = [];
    if (endOfLife !== null && endOfLife <= thisYear + 4) reasons.push(`expected life ends ${endOfLife}`);
    if (poor) reasons.push(`condition ${a.condition} of 5`);
    rows.push({ ...a, replace_year: year, reason: reasons.join('; ') });
  }
  rows.sort((a, b) => a.replace_year - b.replace_year || a.tag.localeCompare(b.tag));
  const budget = Array.from({ length: 5 }, (_, i) => {
    const inYear = rows.filter((r) => r.replace_year === thisYear + i);
    return {
      year: thisYear + i,
      assets: inYear.length,
      cost: inYear.reduce((sum, r) => sum + (r.replacement_cost || 0), 0),
      missing_cost: inYear.filter((r) => r.replacement_cost === null).length,
    };
  });
  return { assets: rows, budget };
}

function dataQuality(assets, orders, today) {
  const serials = new Map();
  for (const a of assets) {
    if (!a.serial_number) continue;
    const key = a.serial_number.toLowerCase();
    serials.set(key, (serials.get(key) || 0) + 1);
  }
  const openOrders = orders.filter((o) => o.status === 'Open' || o.status === 'In Progress');
  const issues = [];
  for (const a of assets) {
    const flag = (issue) => issues.push({ asset_id: a.id, tag: a.tag, name: a.name, issue });
    const mine = openOrders.filter((o) => o.asset_id === a.id);
    if (a.status !== 'Retired') {
      if (!a.serial_number) flag('Missing serial number');
      if (!a.department || !a.room) flag('Missing location (department or room)');
      if (!a.install_date) flag('Missing install date');
      if (a.condition === null) flag('Missing condition rating');
      if (a.replacement_cost === null) flag('Missing replacement cost');
    }
    if (a.serial_number && serials.get(a.serial_number.toLowerCase()) > 1) flag('Serial number used on more than one asset');
    if (a.install_date && a.install_date > today) flag('Install date is in the future');
    if (a.last_maintenance_date && a.last_maintenance_date > today) flag('Last maintenance date is in the future');
    if (a.install_date && a.last_maintenance_date && a.last_maintenance_date < a.install_date) flag('Maintained before it was installed');
    if (a.status === 'Retired' && mine.length) flag('Retired but still has open work orders');
    if (a.status === 'Under Repair' && !mine.some((o) => o.type === 'Repair')) flag('Marked Under Repair with no open repair order');
    if (a.status === 'In Service' && mine.some((o) => o.type === 'Repair')) flag('Marked In Service with an open repair order');
  }
  const flagged = new Set(issues.map((i) => i.asset_id)).size;
  const score = assets.length ? Math.round((100 * (assets.length - flagged)) / assets.length) : null;
  return { total_assets: assets.length, assets_with_issues: flagged, score, issues };
}

function toCsv(rows) {
  const columns = ASSET_FIELDS;
  const cell = (v) => {
    let s = v === null || v === undefined ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop Excel running it as a formula
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.join(','), ...rows.map((r) => columns.map((c) => cell(r[c])).join(','))].join('\r\n');
}

// ---------- routes ----------
function createEam(dbPath, { today = localToday } = {}) {
  const db = openDatabase(dbPath);
  const ready = db.exec(SCHEMA);
  const router = express.Router();

  // Writes run one at a time inside a transaction, so a record change and its
  // history entry are saved together or not at all.
  let queue = Promise.resolve();
  const write = (work) => {
    const result = queue.then(async () => {
      await db.run('BEGIN IMMEDIATE');
      try {
        const value = await work();
        await db.run('COMMIT');
        return value;
      } catch (err) {
        await db.run('ROLLBACK');
        throw err;
      }
    });
    queue = result.catch(() => {});
    return result;
  };

  const route = (handler) => async (req, res) => {
    try {
      await ready;
      await handler(req, res);
    } catch (err) {
      if (/UNIQUE constraint failed: assets.tag/.test(err.message)) {
        return res.status(409).json({ error: 'That asset tag is already in use' });
      }
      if (!err.status) console.error(err);
      res.status(err.status || 500).json({ error: err.status ? err.message : 'Server error' });
    }
  };

  const allAssets = () => db.all('SELECT * FROM assets ORDER BY tag');
  const allOrders = () =>
    db.all(`
      SELECT w.*, a.tag, a.name AS asset_name, a.department, a.room
      FROM work_orders w JOIN assets a ON a.id = w.asset_id
      ORDER BY CASE w.status WHEN 'Open' THEN 1 WHEN 'In Progress' THEN 2 ELSE 3 END,
        CASE w.priority WHEN 'Urgent' THEN 1 WHEN 'High' THEN 2 WHEN 'Normal' THEN 3 ELSE 4 END,
        w.opened_at DESC, w.id DESC`);

  const findAsset = async (id) => {
    const asset = await db.get('SELECT * FROM assets WHERE id = ?', [id]);
    if (!asset) throw new HttpError(404, 'Asset not found');
    return asset;
  };

  // Must be called inside write().
  const updateAsset = async (asset, changes, changedBy) => {
    const changed = Object.keys(changes).filter((f) => changes[f] !== asset[f]);
    if (!changed.length) return;
    await db.run(
      `UPDATE assets SET ${changed.map((f) => `${f} = ?`).join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [...changed.map((f) => changes[f]), asset.id],
    );
    for (const f of changed) {
      await db.run(
        'INSERT INTO asset_history (asset_id, field, old_value, new_value, changed_by) VALUES (?, ?, ?, ?, ?)',
        [asset.id, f, asset[f], changes[f], changedBy],
      );
    }
  };

  const who = (body) => (typeof body?.changed_by === 'string' && body.changed_by.trim()) || 'Anonymous';

  router.get('/assets', route(async (req, res) => res.json(await allAssets())));

  router.get('/assets/export.csv', route(async (req, res) => {
    res.type('text/csv').attachment('assets.csv').send(toCsv(await allAssets()));
  }));

  router.post('/assets', route(async (req, res) => {
    const asset = readAsset(req.body);
    if (!asset.tag || !asset.name) throw new HttpError(400, 'tag and name are required');
    const fields = Object.keys(asset);
    const id = await write(async () => {
      const result = await db.run(
        `INSERT INTO assets (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
        fields.map((f) => asset[f]),
      );
      await db.run(
        'INSERT INTO asset_history (asset_id, field, new_value, changed_by) VALUES (?, ?, ?, ?)',
        [result.id, 'created', asset.tag, who(req.body)],
      );
      return result.id;
    });
    res.status(201).json(await findAsset(id));
  }));

  router.put('/assets/:id', route(async (req, res) => {
    const changes = readAsset(req.body);
    await write(async () => updateAsset(await findAsset(req.params.id), changes, who(req.body)));
    res.json(await findAsset(req.params.id));
  }));

  router.get('/assets/:id/history', route(async (req, res) => {
    await findAsset(req.params.id);
    res.json(await db.all('SELECT * FROM asset_history WHERE asset_id = ? ORDER BY id DESC', [req.params.id]));
  }));

  router.get('/work-orders', route(async (req, res) => res.json(await allOrders())));

  router.post('/work-orders', route(async (req, res) => {
    const { asset_id, type, priority = 'Normal' } = req.body || {};
    const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
    if (!ORDER_TYPES.includes(type)) throw new HttpError(400, `type must be one of: ${ORDER_TYPES.join(', ')}`);
    if (!PRIORITIES.includes(priority)) throw new HttpError(400, `priority must be one of: ${PRIORITIES.join(', ')}`);
    if (!description) throw new HttpError(400, 'description is required');
    const id = await write(async () => {
      const asset = await findAsset(asset_id);
      if (asset.status === 'Retired') throw new HttpError(409, 'Retired assets cannot get new work orders');
      const result = await db.run(
        'INSERT INTO work_orders (asset_id, type, priority, description) VALUES (?, ?, ?, ?)',
        [asset.id, type, priority, description],
      );
      if (type === 'Repair' && asset.status === 'In Service') {
        await updateAsset(asset, { status: 'Under Repair' }, `Work order #${result.id}`);
      }
      return result.id;
    });
    res.status(201).json({ id });
  }));

  router.put('/work-orders/:id', route(async (req, res) => {
    const { status } = req.body || {};
    const resolution = typeof req.body?.resolution === 'string' ? req.body.resolution.trim() : '';
    if (!ORDER_STATUSES.includes(status)) throw new HttpError(400, `status must be one of: ${ORDER_STATUSES.join(', ')}`);
    await write(async () => {
      const order = await db.get('SELECT * FROM work_orders WHERE id = ?', [req.params.id]);
      if (!order) throw new HttpError(404, 'Work order not found');
      if (order.status === 'Completed' || order.status === 'Cancelled') {
        throw new HttpError(409, 'This work order is closed. Open a new one instead.');
      }
      if (status === 'Completed' && !resolution) throw new HttpError(400, 'Describe what was done before completing');
      const closing = status === 'Completed' || status === 'Cancelled';
      await db.run(
        `UPDATE work_orders SET status = ?, resolution = ?, closed_at = ${closing ? 'CURRENT_TIMESTAMP' : 'NULL'} WHERE id = ?`,
        [status, resolution || null, order.id],
      );
      if (!closing) return;
      const asset = await findAsset(order.asset_id);
      const changes = {};
      if (status === 'Completed' && order.type === 'Preventive') changes.last_maintenance_date = today();
      if (order.type === 'Repair' && asset.status === 'Under Repair') {
        const other = await db.get(
          `SELECT COUNT(*) AS n FROM work_orders WHERE asset_id = ? AND type = 'Repair' AND status IN ('Open', 'In Progress')`,
          [asset.id],
        );
        if (!other.n) changes.status = 'In Service';
      }
      await updateAsset(asset, changes, `Work order #${order.id}`);
    });
    res.json({ message: 'Work order updated' });
  }));

  router.get('/eam/maintenance', route(async (req, res) => res.json(maintenanceDue(await allAssets(), today()))));
  router.get('/eam/replacement', route(async (req, res) => res.json(replacementPlan(await allAssets(), today()))));
  router.get('/eam/data-quality', route(async (req, res) => res.json(dataQuality(await allAssets(), await allOrders(), today()))));

  return { router, ready, close: () => queue.then(() => db.close()) };
}

module.exports = { createEam };
