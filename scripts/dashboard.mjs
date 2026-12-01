#!/usr/bin/env node
// Builds docs/dashboard.html, a self-contained page, from results/bench/*.jsonl.
// Usage: node scripts/dashboard.mjs [A]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const cfg = process.argv[2] ?? 'A'
const read = (c) => existsSync(`results/bench/${c}.jsonl`)
  ? readFileSync(`results/bench/${c}.jsonl`, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : []
const rows = read(cfg)
const base = read('C')
if (!rows.length) { console.error(`no results/bench/${cfg}.jsonl`); process.exit(1) }
const catalog = JSON.parse(readFileSync('lab/scenarios/catalog.json', 'utf8'))
const title = Object.fromEntries((Array.isArray(catalog) ? catalog : catalog.scenarios).map((s) => [s.id, s.title]))

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : 0 }
const k = (n) => n >= 1000 ? `${Math.round(n / 1000)}K` : String(n)

const flakyOk = (r) => r.category === 'flaky' && (r.status === 'skipped' || r.status === 'relabelled_flaky')
const outcome = (r) => {
  if (flakyOk(r)) return { label: 'Flaky, left alone', icon: '↻', cls: 'good' }
  if (r.status !== 'fixed') return { label: r.status.replace(/_/g, ' '), icon: '✕', cls: 'critical' }
  if (r.exact) return { label: 'Exact fix', icon: '✓', cls: 'good' }
  if (r.review === 'mergeable') return { label: 'Fixed, mergeable', icon: '✓', cls: 'good' }
  if (r.review === 'not_mergeable') return { label: 'Fixed, not mergeable', icon: '✕', cls: 'critical' }
  return { label: 'Fixed, unreviewed', icon: '?', cls: 'warning' }
}

const fixed = rows.filter((r) => r.status === 'fixed')
const exact = fixed.filter((r) => r.exact).length
const mergeable = exact + fixed.filter((r) => !r.exact && r.review === 'mergeable').length
const resolved = fixed.length + rows.filter(flakyOk).length
const tokens = fixed.reduce((a, r) => a + r.tokens, 0)
const requests = fixed.reduce((a, r) => a + r.requests, 0)
const q = (p) => { const s = fixed.map((r) => r.tokens).sort((a, b) => a - b); return s[Math.floor(p * (s.length - 1))] }
const baseGreen = base.filter((r) => r.status === 'passes_on_rerun').length

const tiles = [
  ['Resolved', `${resolved}/${rows.length}`, `${fixed.length} fixed + ${rows.filter(flakyOk).length} flaky left alone`],
  ['Exact original fix', String(exact), 'byte-identical to the original code'],
  ['Mergeable on review', `${mergeable} of ${fixed.length}`, 'fixes a reviewer would accept'],
  ['Baseline: rerun only', base.length ? `${baseGreen}/${base.length}` : '-', 'turned green with no model'],
  ['Median attempts · time', `${median(fixed.map((r) => r.attempts))} · ${median(fixed.map((r) => r.seconds))} s`, `${(requests / fixed.length).toFixed(1)} requests, ${k(Math.round(tokens / fixed.length))} tokens (mean)`],
  ['API cost', '$0', 'free tiers only'],
]

// Horizontal bars: tokens per scenario, sorted descending.
const bars = [...rows].sort((a, b) => b.tokens - a.tokens)
const W = 760, rowH = 22, padL = 150, padR = 170, top = 28
const H = top + bars.length * rowH + 30
const max = Math.max(...bars.map((r) => r.tokens), 1)
const step = max > 300000 ? 100000 : 50000
const ticks = []; for (let t = 0; t <= max; t += step) ticks.push(t)
const xmax = Math.max(max, ticks.at(-1))
const sx = (v) => padL + (v / xmax) * (W - padL - padR)
let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="chart-title" class="chart">`
for (const t of ticks) {
  svg += `<line x1="${sx(t)}" x2="${sx(t)}" y1="${top - 6}" y2="${H - 24}" class="grid"/>`
  svg += `<text x="${sx(t)}" y="${H - 8}" class="tick" text-anchor="middle">${k(t)}</text>`
}
bars.forEach((r, i) => {
  const y = top + i * rowH, o = outcome(r), w = Math.max(sx(r.tokens) - padL, 0)
  const tip = esc(`${r.id} · ${title[r.id] ?? ''}|${o.label}|${r.tokens.toLocaleString('en-US')} tokens · ${r.requests} requests · ${r.attempts} attempt(s) · ${r.seconds} s`)
  svg += `<g class="bar" data-tip="${tip}" tabindex="0">`
  svg += `<rect x="0" y="${y}" width="${W}" height="${rowH}" class="hit"/>`
  svg += `<text x="${padL - 10}" y="${y + rowH / 2 + 4}" text-anchor="end" class="label">${esc(r.id)} <tspan class="muted">${esc(r.category)}</tspan></text>`
  if (w > 0) svg += `<path d="M${padL},${y + 4} h${Math.max(w - 4, 0)} a4,4 0 0 1 4,4 v${rowH - 16} a4,4 0 0 1 -4,4 h${-Math.max(w - 4, 0)} z" class="fill"/>`
  const note = o.cls === 'good' && o.label === 'Exact fix' ? '' : ` · ${o.label}`
  const showVal = i < 3 || note
  if (showVal) svg += `<text x="${padL + w + 8}" y="${y + rowH / 2 + 4}" class="value">${k(r.tokens)}<tspan class="${o.cls === 'good' ? 'muted' : 'flag'}">${esc(note)}</tspan></text>`
  svg += `</g>`
})
svg += `<line x1="${padL}" x2="${padL}" y1="${top - 6}" y2="${H - 24}" class="axis"/></svg>`

const tableRows = [...rows].sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true })).map((r) => {
  const o = outcome(r)
  return `<tr><td>${esc(r.id)}</td><td>${esc(title[r.id] ?? '')}</td><td>${esc(r.category)}</td><td>${esc(r.difficulty)}</td>
<td><span class="st ${o.cls}" aria-hidden="true">${o.icon}</span> ${esc(o.label)}</td><td class="n">${r.attempts}</td><td class="n">${r.seconds}</td><td class="n">${r.requests}</td><td class="n">${r.tokens.toLocaleString('en-US')}</td></tr>`
}).join('\n')

const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Aegis-DSH benchmark</title>
<style>
:root{--plane:#f9f9f9;--surface:#fff;--ink:#191919;--ink2:#666;--grid:#e6e6e6;--s1:#257de0;--good:#0aac23;--warning:#c98a00;--critical:#dc3c3d;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--plane:#0b0b0b;--surface:#191919;--ink:#efefef;--ink2:#9c9c9c;--grid:#2c2c2c;--s1:#338ced;--good:#0aac23;--warning:#fbb315;--critical:#eb6263}}
*{box-sizing:border-box}body{margin:0;background:var(--plane);color:var(--ink);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1000px;margin:0 auto;padding:32px 20px 60px}h1{font-size:24px;margin:0 0 4px}h2{font-size:16px;margin:32px 0 4px}
.sub{color:var(--ink2);margin:0 0 20px}.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.tile{background:var(--surface);border-radius:10px;padding:14px 16px}.tile .k{color:var(--ink2);font-size:12px}.tile .v{font-size:24px;font-weight:650;margin:2px 0}.tile .d{color:var(--ink2);font-size:12px}
.card{background:var(--surface);border-radius:10px;padding:16px;margin-top:8px;overflow-x:auto}
.chart{width:100%;min-width:620px;height:auto;display:block}.grid{stroke:var(--grid);stroke-width:1}.axis{stroke:var(--ink2);stroke-width:1}
.tick,.muted{fill:var(--ink2);font-size:11px}.label{fill:var(--ink);font-size:12px}.value{fill:var(--ink);font-size:11px}.flag{fill:var(--critical);font-size:11px}
.fill{fill:var(--s1)}.hit{fill:transparent}.bar:hover .fill,.bar:focus .fill{opacity:.8}.bar:focus{outline:none}
#tip{position:fixed;pointer-events:none;background:var(--surface);color:var(--ink);border:1px solid var(--grid);border-radius:8px;padding:8px 10px;font-size:12px;box-shadow:0 4px 14px rgba(0,0,0,.15);max-width:340px;display:none}
#tip b{display:block}#tip span{color:var(--ink2);display:block}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--grid);vertical-align:top}th{color:var(--ink2);font-weight:500}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}.st{font-weight:700}.st.good{color:var(--good)}.st.warning{color:var(--warning)}.st.critical{color:var(--critical)}
.note{color:var(--ink2);font-size:12px;margin-top:8px}a{color:var(--s1)}
</style></head><body><main>
<h1>Aegis-DSH benchmark</h1>
<p class="sub">Config ${esc(cfg)}: dsh fixer through a budget router over free model tiers, on ${rows.length} injected CI failures in a pinned finance-auditor repo. Generated ${new Date().toISOString().slice(0, 10)} from <code>results/bench/${esc(cfg)}.jsonl</code>.</p>
<section class="tiles">${tiles.map(([kk, v, d]) => `<div class="tile"><div class="k">${esc(kk)}</div><div class="v">${esc(v)}</div><div class="d">${esc(d)}</div></div>`).join('')}</section>
<h2 id="chart-title">Tokens per scenario</h2>
<p class="sub" style="margin:0">Half of all fixes cost ${k(q(0.25))}–${k(q(0.75))} tokens; context growth, not retries, drives the outliers. Hover a bar for details.</p>
<div class="card">${svg}</div>
<p class="note">Green CI is not a correct fix: the one non-mergeable run regenerated test fixtures from a bad data change. Every stage passed; only review caught it.</p>
<h2>All scenarios</h2>
<div class="card"><table><thead><tr><th>ID</th><th>Failure</th><th>Category</th><th>Difficulty</th><th>Outcome</th><th class="n">Attempts</th><th class="n">Seconds</th><th class="n">Requests</th><th class="n">Tokens</th></tr></thead><tbody>
${tableRows}
</tbody></table></div>
<p class="note"><a href="https://github.com/zainabbas14/aegis-dsh">github.com/zainabbas14/aegis-dsh</a></p>
</main><div id="tip" role="tooltip"></div>
<script>
const tip=document.getElementById('tip')
function show(g,e){const [a,b,c]=g.dataset.tip.split('|');tip.innerHTML='';for(const [t,tag] of [[a,'b'],[b,'span'],[c,'span']]){const n=document.createElement(tag);n.textContent=t;tip.appendChild(n)}
tip.style.display='block';const r=e&&e.clientX!==undefined?{x:e.clientX,y:e.clientY}:(()=>{const b=g.getBoundingClientRect();return{x:b.left+160,y:b.top}})()
tip.style.left=Math.min(r.x+14,innerWidth-tip.offsetWidth-8)+'px';tip.style.top=(r.y+14)+'px'}
for(const g of document.querySelectorAll('.bar')){g.addEventListener('mousemove',e=>show(g,e));g.addEventListener('focus',()=>show(g));g.addEventListener('mouseleave',()=>tip.style.display='none');g.addEventListener('blur',()=>tip.style.display='none')}
</script></body></html>`

mkdirSync('docs', { recursive: true })
writeFileSync('docs/dashboard.html', html)
console.log(`wrote docs/dashboard.html (${rows.length} scenarios, ${resolved} resolved, ${mergeable} mergeable)`)
