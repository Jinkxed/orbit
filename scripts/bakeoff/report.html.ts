import type { BakeoffRow, Side } from './run.ts'

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function cell(row: BakeoffRow, side: Side): string {
  const c = row[side]
  const body = c.error
    ? `<div class="err">Failed</div>`
    : `<div class="out">${esc(c.text ?? '')}</div>`
  return `<td><div class="side">${side}</div>${body}<div class="ms">${(c.ms / 1000).toFixed(1)}s</div></td>`
}

function rowHtml(row: BakeoffRow): string {
  const pick = (v: string, label: string) =>
    `<label><input type="radio" name="pick-${row.id}" value="${v}" data-row="${row.id}"> ${label}</label>`
  return `<tr>
<td class="src"><div>${esc(row.session.folder)}</div><div class="ms">${esc(row.session.date)}</div><div class="prev">${esc(row.inputPreview)}</div></td>
<td class="task">${esc(row.task)}</td>
${cell(row, 'A')}${cell(row, 'B')}
<td class="pick">${pick('A', 'A')}${pick('B', 'B')}${pick('tie', 'Tie')}</td>
</tr>`
}

/**
 * The self-contained report page. It carries neither backend names nor the A/B mapping (that lives in
 * results.json); picks live in localStorage and in the Copy picks JSON.
 */
export function renderReport(runId: string, rows: BakeoffRow[]): string {
  const ids = JSON.stringify(rows.map((r) => r.id)).replace(/</g, '\\u003c')
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Housekeeping bake-off ${esc(runId)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body{background:#fff;color:#111;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;padding:24px 32px}
h1{font-size:20px;margin:0 0 4px}p.lead{color:#555;margin:0 0 16px;max-width:70ch}
.top{display:flex;gap:24px;align-items:center;margin:16px 0;flex-wrap:wrap}
button{font:inherit;padding:6px 14px;border:1px solid #bbb;background:#fff;border-radius:6px;cursor:pointer}
table{border-collapse:collapse;width:100%}th,td{border-top:1px solid #e3e3e3;padding:10px 12px;vertical-align:top;text-align:left}
th{font-size:12px;color:#666;font-weight:600}
.src{width:24%}.task{width:7%;font-weight:600}.pick{width:11%;white-space:nowrap}.pick label{display:block}
.prev{color:#555;font-size:13px;margin-top:6px}.ms{color:#777;font-size:12px}.side{font-size:12px;font-weight:600;color:#777}
.err{color:#a40000}.out{white-space:pre-wrap}
details{margin:8px 0}
</style></head><body>
<h1>Housekeeping bake-off</h1>
<p class="lead">Run ${esc(runId)}. Each row shows two outputs for the same input, side order randomized and unlabeled. Pick the better one, or tie. Picks save in this page; Copy picks puts them on the clipboard.</p>
<div class="top">
<button id="copy" type="button">Copy picks</button><span id="status" class="ms"></span>
<details><summary>Overall pick (names the backends)</summary>
<label><input type="radio" name="overall" value="claude"> Claude</label>
<label><input type="radio" name="overall" value="codex"> Codex</label>
<label><input type="radio" name="overall" value="tie"> Tie</label></details>
</div>
<table><thead><tr><th>Source session</th><th>Task</th><th>Output A</th><th>Output B</th><th>Pick</th></tr></thead>
<tbody>${rows.map(rowHtml).join('\n')}</tbody></table>
<script>
(function(){
var RUN=${JSON.stringify(runId)},IDS=${ids},KEY='orbit-bakeoff-'+RUN,picks={};
function load(){try{picks=JSON.parse(localStorage.getItem(KEY)||'{}')}catch(e){picks={}}}
function save(){try{localStorage.setItem(KEY,JSON.stringify(picks))}catch(e){}}
load();
function apply(){IDS.forEach(function(id){var v=picks[id];if(!v)return;var el=document.querySelector('input[name="pick-'+id+'"][value="'+v+'"]');if(el)el.checked=true});
if(picks.overall){var o=document.querySelector('input[name="overall"][value="'+picks.overall+'"]');if(o)o.checked=true}}
apply();
document.addEventListener('change',function(e){var t=e.target;if(t.name==='overall')picks.overall=t.value;else if(t.dataset.row)picks[t.dataset.row]=t.value;save()});
document.getElementById('copy').addEventListener('click',function(){
var out={run:RUN,overall:picks.overall||null,picks:{}};IDS.forEach(function(id){if(picks[id])out.picks[id]=picks[id]});
var text=JSON.stringify(out);var s=document.getElementById('status');
function done(m){s.textContent=m}
if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(text).then(function(){done('Copied '+Object.keys(out.picks).length+' picks')},function(){done('Copy failed')})}else{done('Clipboard unavailable')}});
})();
</script></body></html>
`
}
