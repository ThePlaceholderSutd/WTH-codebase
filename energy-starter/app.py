"""Home energy monitor (tamagot-GPT) - Flask backend.

ESP32 hubs POST readings to /api/readings; the dashboard polls /api/latest
and /api/forecast. Data is stored in a local SQLite file (energy.db).
Forecasts and reports come from the prediction model in model/ (see model/engine.py).
model/history_db.py can also persist the synthetic history into energy.db (`daily_kwh` table):
  python model/history_db.py

Run:  python app.py   (listens on all interfaces, port 5000)
"""
import datetime as dt
import sqlite3
import time
from pathlib import Path

from flask import Flask, jsonify, redirect, render_template, request, url_for

from model import engine

DB = str(Path(__file__).resolve().parent / "energy.db")  # works from any cwd
TARIFF_SGD_PER_KWH = engine.TARIFF  # SP Group Q4 2026 incl. GST, from model/simulate_usage.py
MAX_GAP_S = 60  # Ignore gaps longer than this when integrating (sensor offline).
ONLINE_S = 15  # A plug counts as online if it reported within this many seconds.

app = Flask(__name__)


def db():
    con = sqlite3.connect(DB)
    con.row_factory = sqlite3.Row
    return con


with db() as con:
    con.execute(
        "CREATE TABLE IF NOT EXISTS readings ("
        "id INTEGER PRIMARY KEY, plug TEXT NOT NULL, watts REAL NOT NULL, ts REAL NOT NULL)"
    )
    con.execute("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")


# ----------------------------------------------------------------------------- settings
def saved_settings():
    """(area, flat_type) chosen in the setup step, or None if not set up yet."""
    with db() as con:
        s = {r["key"]: r["value"] for r in con.execute("SELECT key, value FROM settings")}
    if engine.is_valid(s.get("area"), s.get("flat_type")):
        return s["area"], s["flat_type"]
    return None


def current_household():
    """The household model for the saved settings (or the reference household until set up)."""
    setup = saved_settings()
    return engine.household(*(setup or engine.REFERENCE_HOUSEHOLD)), setup is None


# ----------------------------------------------------------------------------- readings
# The household has 3 sensors (Aircon, Fridge, TV). Readings from any other plug name are still
# stored, but the dashboards and the model only use plugs that map to one of those sensors.
def is_sensor(plug):
    return engine.plug_to_appliance(plug) is not None


def latest_rows():
    """Most recent reading for each sensor plug, with an online flag."""
    with db() as con:
        rows = con.execute(
            "SELECT r.plug, r.watts, r.ts FROM readings r "
            "JOIN (SELECT plug, MAX(ts) AS ts FROM readings GROUP BY plug) m "
            "ON r.plug = m.plug AND r.ts = m.ts ORDER BY r.plug"
        ).fetchall()
    now = time.time()
    return [{**dict(r), "online": now - r["ts"] < ONLINE_S} for r in rows if is_sensor(r["plug"])]


def integrate_kwh(rows, bucket=lambda plug, ts: plug):
    """Integrate watts over time (trapezoid rule) per plug, in kWh, summed into bucket(plug, ts)
    (ts = start of each interval). The default bucket is the plug itself."""
    energy_ws, last = {}, {}
    for r in rows:
        p = r["plug"]
        if p in last:
            prev_w, prev_ts = last[p]
            gap = min(r["ts"] - prev_ts, MAX_GAP_S)
            b = bucket(p, prev_ts)
            energy_ws[b] = energy_ws.get(b, 0.0) + (prev_w + r["watts"]) / 2 * gap
        last[p] = (r["watts"], r["ts"])
    return {b: ws / 3_600_000 for b, ws in energy_ws.items()}


def rows_since(start):
    with db() as con:
        rows = con.execute(
            "SELECT plug, watts, ts FROM readings WHERE ts >= ? ORDER BY ts", (start.timestamp(),)
        ).fetchall()
    return [r for r in rows if is_sensor(r["plug"])]


def kwh_since(start):
    return integrate_kwh(rows_since(start))


def kwh_by_hour_today(now):
    """kWh measured by the plugs in each hour of today (24 values)."""
    midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
    t0 = midnight.timestamp()
    by_hour = integrate_kwh(rows_since(midnight), lambda plug, ts: min(23, int((ts - t0) // 3600)))
    return [by_hour.get(h, 0.0) for h in range(24)]


def live_state():
    """Everything the model needs from the real plugs: kWh today, live watts, online plugs."""
    now = dt.datetime.now()
    midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
    latest = latest_rows()
    online = {p["plug"] for p in latest if p["online"]}
    live_watts = {p["plug"]: p["watts"] for p in latest if p["online"]}
    return now, kwh_since(midnight), live_watts, online


# ----------------------------------------------------------------------------- pages
def dashboard(template, page):
    """Dashboards need a household (area + flat type) first: until then, send people to Settings."""
    if saved_settings() is None:
        return redirect(url_for("settings_page"))
    return render_template(template, page=page)


@app.get("/")
def index():
    return dashboard("index.html", "overview")


@app.get("/settings")
def settings_page():
    """Household settings: planning area + flat type set the monthly limit and the rooms."""
    return render_template("settings.html", page="settings", first_run=saved_settings() is None)


# Daily/weekly/monthly dashboards share templates/period.html; `page` picks the view.
# All pages extend templates/base.html (shared header, nav and static/app.css).
# The .html aliases keep old links (e.g. /weekly.html) working.
for _page in ("daily", "weekly", "monthly"):
    _view = (lambda p: lambda: dashboard("period.html", p))(_page)
    app.add_url_rule(f"/{_page}", f"{_page}_page", _view)
    app.add_url_rule(f"/{_page}.html", f"{_page}_file", _view)


# ----------------------------------------------------------------------------- API
@app.post("/api/readings")
def add_reading():
    """Body: {"plug": "fridge", "watts": 42.5}
    or the phone-page payload {"appliance": "AC", "watts": 1150, "state": "on"|"off"|"standby"}.
    The server adds the timestamp; state "off" is stored as 0 W."""
    data = request.get_json(silent=True) or {}
    try:
        plug = str(data.get("plug") or data["appliance"])[:32]
        watts = 0.0 if data.get("state") == "off" else float(data["watts"])
    except (KeyError, TypeError, ValueError):
        return {"ok": False, "error": "need JSON {plug, watts} or {appliance, watts, state}"}, 400
    with db() as con:
        con.execute(
            "INSERT INTO readings (plug, watts, ts) VALUES (?, ?, ?)",
            (plug, watts, time.time()),
        )
    return {"ok": True}


@app.get("/api/latest")
def latest():
    """Most recent reading for each plug."""
    return jsonify(latest_rows())


@app.get("/api/settings")
def get_settings():
    setup = saved_settings()
    hh, _ = current_household()
    return jsonify({"needs_setup": setup is None,
                    "household": engine.describe(hh) if setup else None,
                    "options": engine.options()})


@app.post("/api/settings")
def set_settings():
    """Body: {"area": "PUNGGOL", "flat_type": "four_rm"}"""
    data = request.get_json(silent=True) or {}
    area, flat = str(data.get("area", "")).upper(), data.get("flat_type")
    if not engine.is_valid(area, flat):
        return {"ok": False, "error": "unknown area or flat_type", "flat_types": list(engine.FLAT_TYPES)}, 400
    with db() as con:
        con.executemany("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
                        [("area", area), ("flat_type", flat)])
    return {"ok": True, "household": engine.describe(engine.household(area, flat))}


@app.get("/api/forecast")
def forecast():
    """Month-to-date and projected month-end kWh/cost, mood and limit check, from the model."""
    hh, needs_setup = current_household()
    now, today_kwh, live_watts, _ = live_state()
    month_start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    result = engine.live_forecast(hh, today_kwh, live_watts, now)
    result.update({
        "kwh_so_far": result["month_to_date_kwh"],
        "per_plug_kwh": {p: round(v, 4) for p, v in kwh_since(month_start).items()},
        "per_plug_kwh_today": {p: round(v, 4) for p, v in today_kwh.items()},
        "needs_setup": needs_setup,
    })
    return jsonify(result)


@app.get("/api/report/daily")
def report_daily():
    hh, needs_setup = current_household()
    now, today_kwh, live_watts, online = live_state()
    rep = engine.daily_report(hh, today_kwh, live_watts, online, now, hourly_tracked=kwh_by_hour_today(now))
    return jsonify({**rep, "needs_setup": needs_setup})


@app.get("/api/report/weekly")
def report_weekly():
    """?week=N (default: latest completed week), or ?day=D for the 7 days ending on completed day D."""
    hh, needs_setup = current_household()
    try:
        rep = engine.weekly_report(hh, request.args.get("week"), request.args.get("day"))
    except ValueError as e:
        return {"ok": False, "error": str(e), "available_weeks": engine.available_weeks(hh)}, 400
    return jsonify({**rep, "needs_setup": needs_setup})


@app.get("/api/report/monthly")
def report_monthly():
    """Month summary; an unfinished month is judged on the same live projection as /api/forecast."""
    hh, needs_setup = current_household()
    now, today_kwh, live_watts, _ = live_state()
    proj = engine.live_forecast(hh, today_kwh, live_watts, now)["projected_kwh"]
    return jsonify({**engine.monthly_report(hh, projected_kwh=proj), "needs_setup": needs_setup})


if __name__ == "__main__":
    # host 0.0.0.0 so the ESP32 on the same Wi-Fi can reach your laptop.
    app.run(host="0.0.0.0", port=5000, debug=True)
