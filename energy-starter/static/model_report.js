/* model_report.js - the history-based "Model prediction" card on the weekly page
 * (templates/period.html, section #modelCard; only rendered when page == "weekly").
 * Read-only: it fetches /api/report/weekly and never touches the page's own dashboard code
 * (static/dashboard.js). Needs static/common.js (window.HE) and the shared styles in static/app.css.
 *
 * Every number comes from the weekly report "as of" the last completed week, so the card is
 * consistent with itself (it can differ from the live forecast elsewhere on the page).
 */
(function () {
  "use strict";
  const { $, escapeHtml: esc, num, sgd, signed, fmtDate, getJSON } = window.HE;
  const REFRESH_MS = 60000;
  const card = $("modelCard");
  if (!card) return;

  let report = null, error = null;
  // plain-language states (no raw server errors in the UI)
  const NOT_READY = "The prediction appears after the first full week of the month. Check back after Sunday.";

  // ---------- rendering
  // status: optional mood sprite + label under the note (never colour alone)
  const box = (label, value, note, status) => `
    <div class="kpi-box">
      <div class="kpi-lbl">${label}</div>
      <div class="kpi-val">${value}</div>
      <div class="kpi-note">${note}</div>
      ${status ? `<div class="kpi-note">${status}</div>` : ""}
    </div>`;

  function kpis(w) {
    const p = w.prediction, b = w.bill;
    const up = b.change_vs_last_month_pct > 0;
    const mood = p.mood || (p.will_exceed_limit ? "worried" : "happy");
    return `<div class="view-kpis model-kpis">
      ${box("Predicted month-end", `${num(p.end_of_month_kwh)} kWh`,
            `Likely ${num(p.range_80pct_kwh[0])}–${num(p.range_80pct_kwh[1])} · limit ${num(w.limit_kwh)}`,
            HE.mood(mood, HE.moodLabel(mood, w.month_to_date_kwh >= w.limit_kwh)))}
      ${box("Chance of exceeding", `${num(p.exceed_probability_pct, 0)}%`,
            p.estimated_limit_crossing_date ? `Expected to cross ${fmtDate(p.estimated_limit_crossing_date, false)}` : "Not expected to cross")}
      ${box("Projected bill", sgd(b.projected_sgd),
            `${up ? "▲" : "▼"} ${signed(b.change_vs_last_month_pct)} vs last month (${sgd(b.last_month_sgd)})`)}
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
    return `<div class="sub-panel-header mc-section"><span class="micro-label" style="margin:0;">Top appliances this week (week ${esc(w.week)})</span>
        <span>% vs a usual week</span></div>
      <div class="legend-bar" style="margin:8px 0 4px;">
        <span class="legend-item"><span class="swatch block actual"></span>Used</span>
        <span class="legend-item"><span class="swatch tick"></span>A usual week</span>
      </div>${bars}`;
  }

  function render() {
    const head = sub => `<div class="card-head"><div>
        <h2 class="section-title">Model prediction</h2>
        <p class="section-sub">${sub}</p></div></div>`;
    if (error || !report) {
      card.innerHTML = head("Learned from your last 2 months of usage.")
        + `<div class="empty-appliances">${esc(error || NOT_READY)}</div>`;
      return;
    }
    const w = report;
    card.innerHTML = head(`Learned from your last 2 months of usage · limit ${num(w.limit_kwh)} kWh · as of week ${esc(w.week)} (${fmtDate(w.report_date, false)})`)
      + kpis(w)
      + ((w.insights || []).length ? `<div class="sub-panel-header"><span class="micro-label" style="margin:0;">What to know</span></div>
         ${HE.insights(w.insights)}` : "")
      + ranking(w);
  }

  // ---------- data
  async function load() {
    try {
      const w = await getJSON("/api/report/weekly");
      report = w.ok !== false && w.prediction ? w : null;
      error = report ? null : NOT_READY;
    } catch (e) {
      error = "Can't reach the hub, so the prediction can't update. It will refresh when the hub is back.";
    }
    render();
  }

  load();
  setInterval(load, REFRESH_MS);
})();
