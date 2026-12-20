'use client'
// Graphiques chiffres style photos d'Eod (20/12) : anneaux, barres par
// jour, courbes, répartition. SVG pur, données réelles, clair/sombre.
export const CHART_COLORS = ['#0b6b45', '#e8c552', '#7ec0a0', '#d9556a', '#3a8fb7', '#b07cc6', '#e08a3c', '#5b8c5a']

export function Donut({ data, size = 150, center, sub }) {
  const total = data.reduce((a, d) => a + Math.max(0, d.value), 0)
  const r = 52, c = 2 * Math.PI * r
  let off = 0
  return (
    <div className="rw-donut" style={{ width: size, height: size }}>
      <svg viewBox="0 0 140 140">
        <circle cx="70" cy="70" r={r} fill="none" strokeWidth="20" className="rw-donut-track" />
        {total > 0 && data.map((d, i) => ({ d, i })).filter(x => x.d.value > 0).map(({ d, i }) => {
          const frac = d.value / total
          const el = <circle key={d.label} cx="70" cy="70" r={r} fill="none" stroke={d.color || CHART_COLORS[i % 8]} strokeWidth="20"
            strokeDasharray={`${Math.max(0, frac * c - 3)} ${c}`} strokeDashoffset={-off * c} transform="rotate(-90 70 70)" strokeLinecap="round" />
          off += frac
          return el
        })}
      </svg>
      <div className="rw-donut-center"><b>{center}</b>{sub && <small>{sub}</small>}</div>
    </div>
  )
}

export function Legend({ data, fmt }) {
  const total = data.reduce((a, d) => a + Math.max(0, d.value), 0)
  return (
    <div className="rw-legend">
      {data.map((d, i) => (
        <div key={d.label} className="rw-legend-row">
          <span className="rw-dot" style={{ background: d.color || CHART_COLORS[i % 8] }} />
          <span className="rw-legend-label">{d.label}</span>
          <b>{fmt(d.value)}</b>
          <span className="mut">{total ? Math.round((d.value / total) * 100) : 0} %</span>
        </div>
      ))}
      {!total && <p className="mut text-sm">Pas encore de données.</p>}
    </div>
  )
}

// Étiquettes d'axe espacées : au plus ~7 libellés, régulièrement répartis,
// et le dernier seulement s'il ne colle pas au précédent.
function showAxisLabel(i, n) {
  if (n <= 7) return true
  const step = Math.ceil(n / 7)
  if (i % step === 0) return true
  return i === n - 1 && (n - 1) % step >= Math.ceil(step / 2)
}

export function Bars({ data, fmt, height = 170 }) {
  const max = Math.max(1, ...data.map(d => Math.max(d.a || 0, d.b || 0)))
  return (
    <div>
      <div className="rw-bars" style={{ height }}>
        {data.map((d, i) => (
          <div key={i} className="rw-bar-col" title={`${d.label} : ${fmt(d.a || 0)}${d.b != null ? ' · ' + fmt(d.b) : ''}`}>
            <div className="rw-bar-pair">
              <div className="rw-bar a" style={{ height: ((d.a || 0) / max) * 100 + '%' }} />
              {d.b != null && <div className="rw-bar b" style={{ height: ((d.b || 0) / max) * 100 + '%' }} />}
            </div>
            <span className="rw-bar-label">{showAxisLabel(i, data.length) ? d.label : ''}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

export function Curve({ data, fmt, height = 150 }) {
  const vals = data.map(d => d.value)
  const max = Math.max(1, ...vals), min = Math.min(0, ...vals)
  const W = 600, H = 180, P = 14
  const x = i => P + (data.length < 2 ? W / 2 : (i / (data.length - 1)) * (W - 2 * P))
  const y = v => H - P - ((v - min) / (max - min || 1)) * (H - 2 * P)
  const pts = data.map((d, i) => `${x(i)},${y(d.value)}`).join(' ')
  const area = data.length ? `${P},${H - P} ${pts} ${x(data.length - 1)},${H - P}` : ''
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="rw-curve" style={{ height }} preserveAspectRatio="none">
        {area && <polygon points={area} className="rw-curve-area" />}
        {pts && <polyline points={pts} fill="none" className="rw-curve-line" strokeWidth="3" strokeLinejoin="round" strokeLinecap="round" />}
        {data.map((d, i) => <circle key={i} cx={x(i)} cy={y(d.value)} r="4" className="rw-curve-dot"><title>{d.label} : {fmt(d.value)}</title></circle>)}
      </svg>
      <div className="rw-curve-labels">{data.map((d, i) => <span key={i}>{showAxisLabel(i, data.length) ? d.label : ''}</span>)}</div>
    </div>
  )
}

export function HBars({ data, fmt }) {
  const max = Math.max(1, ...data.map(d => Math.abs(d.value)))
  return (
    <div className="rw-hbars">
      {data.map((d, i) => (
        <div key={d.label} className="rw-hbar-row">
          <span className="rw-hbar-label">{d.label}{d.sub && <small className="mut"> {d.sub}</small>}</span>
          <span className="rw-hbar-track"><span className="rw-hbar-fill" style={{ width: (Math.abs(d.value) / max) * 100 + '%', background: d.color || CHART_COLORS[i % 8] }} /></span>
          <b>{fmt(d.value)}</b>
        </div>
      ))}
      {!data.length && <p className="mut text-sm">Pas encore de données.</p>}
    </div>
  )
}

export function SegTabs({ options, value, onChange }) {
  return (
    <div className="rw-seg" role="tablist">
      {options.map(o => (
        <button key={o.value} type="button" role="tab" aria-selected={value === o.value}
          className={value === o.value ? 'on' : ''} onClick={() => onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  )
}
