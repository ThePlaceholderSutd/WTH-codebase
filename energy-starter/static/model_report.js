/* model_report.js - the history-based "Model prediction" card on the weekly page
 * (templates/period.html, section #modelCard; only rendered when page == "weekly").
 * Read-only: it fetches /api/report/weekly and never touches the page's own dashboard code
 * (static/dashboard.js). Needs static/common.js (window.HE) and the shared styles in static/app.css.
 *
 * Every number comes from the weekly report "as of" the last completed week, so the card is
 * consistent with itself (it can differ from the live forecast in the banner above it).
 */
(function () {
  "use strict";
  const { $, escapeHtml: esc, num, sgd, signed, fmtDate, getJSON } = window.HE;
  const REFRESH_MS = 60000;
  const card = $("modelCard");
  if (!card) return;

  let report = null, error = null;

  // ---------- rendering
  const box = (label, value, note, tone) => `
    <div class="kpi-box">
      <div class="kpi-lbl">${label}</div>
      <div class="kpi-val">${value}${tone ? ` <span class="tag ${tone[0]}">${tone[1]}</span>` : ""}</div>
      <div class="kpi-note">${note}</div>
    </div>`;

  function kpis(w) {
    const p = w.prediction, b = w.bill;
    const up = b.change_vs_last_month_pct > 0;
    return `<div class="view-kpis model-kpis">
      ${box("Predicted month-end", `${num(p.end_of_month_kwh)} kWh`,
            `Likely ${num(p.range_80pct_kwh[0])}–${num(p.range_80pct_kwh[1])} · limit ${num(w.limit_kwh)}`,
            p.will_exceed_limit ? ["bad", "over limit"] : ["good", "under limit"])}
      ${box("Chance of exceeding", `${num(p.exceed_probability_pct, 0)}%`,
            p.estimated_limit_crossing_date ? `Expected to cross ${fmtDate(p.estimated_limit_crossing_date, false)}` : "Not expected to cross")}
      ${box("Projected bill", sgd(b.projected_sgd),
            `${up ? "▲" : "▼"} ${signed(b.change_vs_last_month_pct)} vs last month (${sgd(b.last_month_sgd)})`)}
      ${box("Used so far", `${num(w.month_to_date_kwh)} kWh`, `${w.days_of_data} days of data this month`)}
    </div>`;
  }

  // Horizontal bars: kWh this week in the series colour, with a tick for a usual week.
  function ranking(w) {
    const rows = (w.appliances && w.appliances.ranking) || [];
    const max = Math.max(...rows.map(r => Math.max(r.kwh_this_week || 0, r.usual_weekly_kwh || 0)), 0.01);
    const bars = rows.map(r => {
      const vs = r.vs_usual_pct;
      return `<div class="mc-row">
        <div class="mc-name">${esc(r.appliance)}</div>
        <div class="mc-track"><div class="mc-bar" style="width:${(r.kwh_this_week || 0) / max * 100}%"></div>
          <div class="mc-mark" style="left:${(r.usual_weekly_kwh || 0) / max * 100}%" title="Usual week ${num(r.usual_weekly_kwh)} kWh"></div></div>
        <div class="mc-val"><strong>${num(r.kwh_this_week)} kWh</strong>
          <span class="mc-delta ${vs > 10 ? "bad" : vs < -10 ? "good" : ""}">${signed(vs, 0)}</span></div>
      </div>`;
    }).join("");
    return `<div class="sub-panel-header" style="margin-top:18px;"><span class="micro-label" style="margin:0;">Top appliances this week (week ${esc(w.week)})</span>
        <span>% vs a usual week</span></div>
      <div class="legend-bar" style="margin:8px 0 4px;">
        <span class="legend-item"><span class="swatch block actual"></span>Used</span>
        <span class="legend-item"><span class="swatch tick"></span>A usual week</span>
      </div>${bars}`;
  }

  function render() {
    const head = sub => `<div class="card-head"><div>
        <div class="section-title">Model prediction</div>
        <div class="section-sub">${sub}</div></div></div>`;
    if (error || !report) {
      card.innerHTML = head("Learned from your last 2 months of usage")
        + `<div class="empty-appliances">${esc(error || "Not enough data yet.")}</div>`;
      return;
    }
    const w = report;
    card.innerHTML = head(`Learned from your last 2 months of usage · limit ${num(w.limit_kwh)} kWh · as of week ${esc(w.week)} (${fmtDate(w.report_date, false)})`)
      + kpis(w)
      + ((w.insights || []).length ? `<div class="sub-panel-header"><span class="micro-label" style="margin:0;">What to know</span></div>
         ${w.insights.map(t => `<div class="mini-row" style="display:block;">💡 ${esc(t)}</div>`).join("")}` : "")
      + ranking(w);
  }

  // ---------- data
  async function load() {
    try {
      const w = await getJSON("/api/report/weekly");
      report = w.ok !== false && w.prediction ? w : null;
      error = report ? null : (w.error || "No completed week yet.");
    } catch (e) {
      error = "Could not reach the server for model data.";
    }
    render();
  }

  load();
  setInterval(load, REFRESH_MS);
})();
