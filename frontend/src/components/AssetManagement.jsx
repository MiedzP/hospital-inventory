import { useState, useEffect, useCallback } from 'react'

const API = 'http://localhost:5000/api'
const STATUSES = ['In Service', 'Under Repair', 'Out of Service', 'Retired']
const VIEWS = [
  ['register', 'Asset Register'],
  ['orders', 'Work Orders'],
  ['maintenance', 'Maintenance Due'],
  ['replacement', 'Replacement Plan'],
  ['quality', 'Data Quality'],
]
// [field, label, input type]
const FORM_FIELDS = [
  ['tag', 'Asset tag *', 'text'],
  ['name', 'Name *', 'text'],
  ['category', 'Category', 'text'],
  ['serial_number', 'Serial number', 'text'],
  ['department', 'Department', 'text'],
  ['floor', 'Floor', 'text'],
  ['room', 'Room', 'text'],
  ['status', 'Status', 'status'],
  ['condition', 'Condition (1 poor, 5 new)', 'number'],
  ['install_date', 'Install date', 'date'],
  ['expected_life_years', 'Expected life (years)', 'number'],
  ['replacement_cost', 'Replacement cost ($)', 'number'],
  ['maintenance_interval_days', 'Maintain every (days)', 'number'],
  ['last_maintenance_date', 'Last maintenance', 'date'],
]
const EMPTY = Object.fromEntries(FORM_FIELDS.map(([f]) => [f, f === 'status' ? 'In Service' : '']))

const money = (n) => (n === null ? '—' : `$${n.toLocaleString('en-US')}`)

async function api(path, options) {
  const response = await fetch(API + path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`)
  return data
}

function Table({ columns, rows, empty }) {
  if (!rows.length) return <div className="empty-state"><p>{empty}</p></div>
  return (
    <div className="eam-scroll">
      <table className="admin-table">
        <thead>
          <tr>{columns.map(([label]) => <th key={label}>{label}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={row.key ?? row.id ?? i}>
              {columns.map(([label, render]) => <td key={label}>{render(row)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export default function AssetManagement() {
  const [view, setView] = useState('register')
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const [form, setForm] = useState(null) // null = closed; form.id set when editing
  const [history, setHistory] = useState([])
  const [changedBy, setChangedBy] = useState('')
  const [order, setOrder] = useState({ asset_id: '', type: 'Repair', priority: 'Normal', description: '' })
  const [closing, setClosing] = useState(null) // { id, resolution }

  const load = useCallback(async () => {
    try {
      const [assets, orders, maintenance, replacement, quality] = await Promise.all(
        ['/assets', '/work-orders', '/eam/maintenance', '/eam/replacement', '/eam/data-quality'].map((p) => api(p)),
      )
      setData({ assets, orders, maintenance, replacement, quality })
      setError('')
    } catch (err) {
      setError(`Could not load assets: ${err.message}`)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  // Runs a change, reloads on success and shows the server's message on failure.
  const save = async (path, method, body, done) => {
    try {
      await api(path, { method, body: JSON.stringify(body) })
      done?.()
      await load()
    } catch (err) {
      setError(err.message)
    }
  }

  const openForm = async (asset) => {
    setError('')
    setHistory([])
    const values = asset && { ...EMPTY, ...Object.fromEntries(Object.entries(asset).map(([k, v]) => [k, v ?? ''])) }
    setForm(asset ? { ...values, original: values } : EMPTY)
    if (asset) {
      try {
        setHistory(await api(`/assets/${asset.id}/history`))
      } catch (err) {
        setError(err.message)
      }
    }
  }

  const submitAsset = (e) => {
    e.preventDefault()
    // Send only edited fields, so a stale form can't undo someone else's change.
    const body = { changed_by: changedBy }
    for (const [f] of FORM_FIELDS) {
      if (!form.id || String(form[f]) !== String(form.original[f])) body[f] = form[f]
    }
    save(form.id ? `/assets/${form.id}` : '/assets', form.id ? 'PUT' : 'POST', body, () => setForm(null))
  }

  const submitOrder = (e) => {
    e.preventDefault()
    save('/work-orders', 'POST', order, () => setOrder({ ...order, asset_id: '', description: '' }))
  }

  const setOrderStatus = (id, status, resolution) =>
    save(`/work-orders/${id}`, 'PUT', { status, resolution }, () => setClosing(null))

  const startOrder = (assetId, type) => {
    setOrder({ asset_id: assetId, type, priority: 'Normal', description: type === 'Preventive' ? 'Scheduled maintenance' : '' })
    setView('orders')
  }

  if (!data) {
    return <div className="admin-container eam"><p>{error || 'Loading assets…'}</p></div>
  }

  const { assets, orders, maintenance, replacement, quality } = data
  const openOrders = orders.filter((o) => o.status === 'Open' || o.status === 'In Progress')
  const query = search.trim().toLowerCase()
  const shown = assets.filter((a) =>
    [a.tag, a.name, a.category, a.department, a.room, a.serial_number, a.status]
      .some((v) => v?.toLowerCase().includes(query)),
  )
  const stats = [
    ['Assets', assets.length],
    ['Open work orders', openOrders.length],
    ['Overdue maintenance', maintenance.filter((m) => m.state === 'Overdue').length],
    ['Data quality', quality.score === null ? '—' : `${quality.score}%`],
  ]

  return (
    <div className="admin-container eam">
      <h2>Enterprise Asset Management</h2>

      <div className="stats">
        {stats.map(([label, value]) => (
          <div className="stat-card" key={label}>
            <div className="stat-number">{value}</div>
            <div className="stat-label">{label}</div>
          </div>
        ))}
      </div>

      <div className="floor-buttons eam-views">
        {VIEWS.map(([key, label]) => (
          <button key={key} className={`floor-btn ${view === key ? 'active' : ''}`} onClick={() => { setView(key); setError('') }}>
            {label}
          </button>
        ))}
      </div>

      {error && <div className="error-message" role="alert">{error}</div>}

      {view === 'register' && (
        <>
          <div className="eam-toolbar">
            <input aria-label="Search assets" placeholder="Search tag, name, department, room, status…" value={search} onChange={(e) => setSearch(e.target.value)} />
            <button onClick={() => openForm(null)}>Add asset</button>
            <a href={`${API}/assets/export.csv`}>Export to Excel (CSV)</a>
          </div>

          {form && (
            <form className="request-section" onSubmit={submitAsset}>
              <h3>{form.id ? `Update ${form.tag}` : 'New asset'}</h3>
              <div className="eam-grid">
                {FORM_FIELDS.map(([field, label, type]) => (
                  <label key={field}>
                    {label}
                    {type === 'status' ? (
                      <select value={form[field]} onChange={(e) => setForm({ ...form, [field]: e.target.value })}>
                        {STATUSES.map((s) => <option key={s}>{s}</option>)}
                      </select>
                    ) : (
                      <input type={type} step={field === 'replacement_cost' ? 'any' : undefined} value={form[field]} required={field === 'tag' || field === 'name'} onChange={(e) => setForm({ ...form, [field]: e.target.value })} />
                    )}
                  </label>
                ))}
                <label>
                  Your name
                  <input value={changedBy} onChange={(e) => setChangedBy(e.target.value)} />
                </label>
              </div>
              <div className="action-buttons">
                <button type="submit">Save</button>
                <button type="button" className="btn-secondary" onClick={() => setForm(null)}>Cancel</button>
              </div>
              {history.length > 0 && (
                <>
                  <h3 className="eam-history">Change history</h3>
                  <Table
                    rows={history}
                    columns={[
                      ['When (UTC)', (h) => h.changed_at],
                      ['Field', (h) => h.field],
                      ['Was', (h) => h.old_value ?? '—'],
                      ['Now', (h) => h.new_value ?? '—'],
                      ['By', (h) => h.changed_by],
                    ]}
                  />
                </>
              )}
            </form>
          )}

          <Table
            rows={shown}
            empty={assets.length ? 'No assets match that search.' : 'No assets yet. Add one to start the register.'}
            columns={[
              ['Tag', (a) => <strong>{a.tag}</strong>],
              ['Name', (a) => a.name],
              ['Location', (a) => [a.department, a.room && `Rm ${a.room}`].filter(Boolean).join(', ') || '—'],
              ['Status', (a) => a.status],
              ['Condition', (a) => (a.condition ? `${a.condition}/5` : '—')],
              ['', (a) => (
                <div className="action-buttons">
                  <button className="btn-small" onClick={() => openForm(a)}>Edit</button>
                  {a.status !== 'Retired' && <button className="btn-small" onClick={() => startOrder(a.id, 'Repair')}>Report defect</button>}
                </div>
              )],
            ]}
          />
        </>
      )}

      {view === 'orders' && (
        <>
          <form className="request-section" onSubmit={submitOrder}>
            <h3>New work order</h3>
            <div className="eam-grid">
              <label>
                Asset
                <select required value={order.asset_id} onChange={(e) => setOrder({ ...order, asset_id: Number(e.target.value) || '' })}>
                  <option value="">Choose an asset</option>
                  {assets.filter((a) => a.status !== 'Retired').map((a) => <option key={a.id} value={a.id}>{a.tag} · {a.name}</option>)}
                </select>
              </label>
              <label>
                Type
                <select value={order.type} onChange={(e) => setOrder({ ...order, type: e.target.value })}>
                  <option>Repair</option><option>Preventive</option><option>Inspection</option>
                </select>
              </label>
              <label>
                Priority
                <select value={order.priority} onChange={(e) => setOrder({ ...order, priority: e.target.value })}>
                  <option>Urgent</option><option>High</option><option>Normal</option><option>Low</option>
                </select>
              </label>
              <label>
                What needs doing?
                <input required value={order.description} onChange={(e) => setOrder({ ...order, description: e.target.value })} />
              </label>
            </div>
            <button type="submit">Open work order</button>
          </form>

          <Table
            rows={orders}
            empty="No work orders yet."
            columns={[
              ['#', (o) => o.id],
              ['Asset', (o) => <><strong>{o.tag}</strong><br />{o.asset_name}</>],
              ['Type', (o) => `${o.type} · ${o.priority}`],
              ['Details', (o) => <>{o.description}{o.resolution && <><br /><em>Done: {o.resolution}</em></>}</>],
              ['Status', (o) => o.status],
              ['', (o) => {
                if (o.status === 'Completed' || o.status === 'Cancelled') return null
                if (closing?.id === o.id) {
                  return (
                    <form className="action-buttons" onSubmit={(e) => { e.preventDefault(); setOrderStatus(o.id, 'Completed', closing.resolution) }}>
                      <input autoFocus required aria-label="What was done" placeholder="What was done?" value={closing.resolution} onChange={(e) => setClosing({ ...closing, resolution: e.target.value })} />
                      <button className="btn-small btn-success" type="submit">Save</button>
                      <button className="btn-small btn-secondary" type="button" onClick={() => setClosing(null)}>Back</button>
                    </form>
                  )
                }
                return (
                  <div className="action-buttons">
                    {o.status === 'Open' && <button className="btn-small" onClick={() => setOrderStatus(o.id, 'In Progress')}>Start</button>}
                    <button className="btn-small btn-success" onClick={() => setClosing({ id: o.id, resolution: '' })}>Complete</button>
                    <button className="btn-small btn-danger" onClick={() => setOrderStatus(o.id, 'Cancelled')}>Cancel order</button>
                  </div>
                )
              }],
            ]}
          />
        </>
      )}

      {view === 'maintenance' && (
        <Table
          rows={maintenance}
          empty="Nothing is overdue or due in the next 30 days."
          columns={[
            ['Tag', (a) => <strong>{a.tag}</strong>],
            ['Name', (a) => a.name],
            ['Department', (a) => a.department || '—'],
            ['Last done', (a) => a.last_maintenance_date || '—'],
            ['Due', (a) => a.due_date || '—'],
            ['State', (a) => <span className={a.state === 'Overdue' ? 'eam-bad' : ''}>{a.state}</span>],
            ['', (a) => (openOrders.some((o) => o.asset_id === a.id && o.type === 'Preventive')
              ? 'Order open'
              : <button className="btn-small" onClick={() => startOrder(a.id, 'Preventive')}>Schedule</button>)],
          ]}
        />
      )}

      {view === 'replacement' && (
        <>
          <h3>Five-year budget</h3>
          <Table
            rows={replacement.budget.map((b) => ({ ...b, key: b.year }))}
            columns={[
              ['Year', (b) => b.year],
              ['Assets', (b) => b.assets],
              ['Estimated cost', (b) => money(b.cost)],
              ['Missing a cost', (b) => b.missing_cost || '—'],
            ]}
          />
          <h3 className="eam-history">Assets to replace</h3>
          <Table
            rows={replacement.assets}
            empty="No assets reach end of life or poor condition in the next five years."
            columns={[
              ['Year', (a) => a.replace_year],
              ['Tag', (a) => <strong>{a.tag}</strong>],
              ['Name', (a) => a.name],
              ['Why', (a) => a.reason],
              ['Cost', (a) => money(a.replacement_cost)],
            ]}
          />
        </>
      )}

      {view === 'quality' && (
        <>
          <p className="eam-note">
            {quality.assets_with_issues} of {quality.total_assets} asset records have at least one problem.
          </p>
          <Table
            rows={quality.issues.map((q) => ({ ...q, key: `${q.asset_id}-${q.issue}` }))}
            empty="No data problems found."
            columns={[
              ['Tag', (q) => <strong>{q.tag}</strong>],
              ['Name', (q) => q.name],
              ['Problem', (q) => q.issue],
              ['', (q) => <button className="btn-small" onClick={() => { setView('register'); openForm(assets.find((a) => a.id === q.asset_id)) }}>Fix record</button>],
            ]}
          />
        </>
      )}
    </div>
  )
}
