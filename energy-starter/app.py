"""Home energy monitor - Flask backend.

ESP32 hubs POST readings to /api/readings; the dashboard polls /api/latest
and /api/forecast. Data is stored in a local SQLite file (energy.db).

The 2 months of household history lives in the `daily_kwh` table of energy.db
(create it once with:  python model/history_db.py). The model in model/simulate_usage.py
learns from it and powers /api/report/weekly, /api/report/monthly and the
`model` block of /api/forecast.

Run:  python app.py   (listens on all interfaces, port 5000)
"""
import calendar
import datetime as dt
import sqlite3
import time
from pathlib import Path

from flask import Flask, jsonify, render_template, request

from model import history_db, simulate_usage as sim

DB = str(Path(__file__).resolve().parent / "energy.db")
TARIFF_SGD_PER_KWH = sim.TARIFF_SGD_PER_KWH  # SP Group Q4 2026 tariff incl. GST; edit in model/simulate_usage.py
MAX_GAP_S = 60  # Ignore gaps longer than this when integrating (sensor offline).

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


@app.get("/")
def index():
    return render_template("daily.html")


@app.get("/daily")
def daily():
    return render_template("daily.html")


@app.get("/weekly")
def weekly():
    return render_template("weekly.html")


@app.get("/monthly")
def monthly():
    return render_template("monthly.html")


# Keep sibling .html navigation working when opened through Flask as well.
@app.get("/daily.html")
def daily_file():
    return render_template("daily.html")


@app.get("/weekly.html")
def weekly_file():
    return render_template("weekly.html")


@app.get("/monthly.html")
def monthly_file():
    return render_template("monthly.html")


@app.post("/api/readings")
def add_reading():
    """Body: {"plug": "fridge", "watts": 42.5}. Server adds the timestamp."""
    data = request.get_json(silent=True) or {}
    try:
        plug = str(data["plug"])[:32]
        watts = float(data["watts"])
    except (KeyError, TypeError, ValueError):
        return {"ok": False, "error": "need JSON {plug, watts}"}, 400
    with db() as con:
        con.execute(
            "INSERT INTO readings (plug, watts, ts) VALUES (?, ?, ?)",
            (plug, watts, time.time()),
        )
    return {"ok": True}


@app.get("/api/latest")
def latest():
    """Most recent reading for each plug."""
    with db() as con:
        rows = con.execute(
            "SELECT r.plug, r.watts, r.ts FROM readings r "
            "JOIN (SELECT plug, MAX(ts) AS ts FROM readings GROUP BY plug) m "
            "ON r.plug = m.plug AND r.ts = m.ts ORDER BY r.plug"
        ).fetchall()
    now = time.time()
    return jsonify([{**dict(r), "online": now - r["ts"] < 15} for r in rows])


def kwh_by_plug(rows):
    """Integrate watts over time (trapezoid rule), per plug, in kWh."""
    energy_ws, last = {}, {}
    for r in rows:
        p = r["plug"]
        if p in last:
            prev_w, prev_ts = last[p]
            gap = min(r["ts"] - prev_ts, MAX_GAP_S)
            energy_ws[p] = energy_ws.get(p, 0.0) + (prev_w + r["watts"]) / 2 * gap
        last[p] = (r["watts"], r["ts"])
    return {p: ws / 3_600_000 for p, ws in energy_ws.items()}


# ---------------------------------------------------------------- history-based model
def model_context():
    """History from energy.db (None if it has not been seeded yet)."""
    return history_db.load(DB, dt.date.today())


def not_seeded():
    return {"ok": False, "error": "No history in energy.db yet. Run: python model/history_db.py"}, 404


def forecast_from_history(ctx):
    """End-of-month prediction learned from the 2 months of history + this month so far."""
    if not ctx["current"]:
        return None
    p = sim.predict_month(ctx["current"], ctx["patterns"], ctx["year"], ctx["month"])
    last_bill = ctx["months"][-1]["bill_sgd"]
    bill = p["proj"] * TARIFF_SGD_PER_KWH
    mood = sim.mood_for(p["proj"] / sim.LIMIT_KWH)
    return {
        "limit_kwh": sim.LIMIT_KWH,
        "days_of_data": len(ctx["current"]),
        "kwh_month_to_date": round(p["mtd"], 2),
        "projected_kwh": round(p["proj"], 1),
        "range_80pct_kwh": [round(p["low"], 1), round(p["high"], 1)],
        "will_exceed_limit": p["proj"] > sim.LIMIT_KWH,
        "exceed_probability_pct": round(p["p_exceed"] * 100, 1),
        "estimated_limit_crossing_date": p["cross_date"],
        "projected_bill_sgd": round(bill, 2),
        "last_month_bill_sgd": last_bill,
        "bill_change_vs_last_month_pct": round((bill / last_bill - 1) * 100, 1),
        "mood": mood,
        "led": sim.LED[mood],
    }


@app.get("/api/forecast")
def forecast():
    """Energy used this month so far, and a projection to month end.

    The top-level fields come from the live ESP32 readings (naive: average power observed
    so far x total seconds in the month, noisy with only minutes of data). The `model`
    block is the history-based prediction (null until energy.db has been seeded).
    """
    now = dt.datetime.now()
    month_start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    days = calendar.monthrange(now.year, now.month)[1]
    with db() as con:
        rows = con.execute(
            "SELECT plug, watts, ts FROM readings WHERE ts >= ? ORDER BY ts",
            (month_start.timestamp(),),
        ).fetchall()

    per_plug = kwh_by_plug(rows)
    kwh_so_far = sum(per_plug.values())
    observed_s = (rows[-1]["ts"] - rows[0]["ts"]) if len(rows) > 1 else 0
    projected_kwh = kwh_so_far / observed_s * days * 86400 if observed_s > 0 else 0.0

    ctx = model_context()
    return jsonify(
        {
            "tariff": TARIFF_SGD_PER_KWH,
            "kwh_so_far": round(kwh_so_far, 4),
            "cost_so_far": round(kwh_so_far * TARIFF_SGD_PER_KWH, 2),
            "projected_kwh": round(projected_kwh, 1),
            "projected_cost": round(projected_kwh * TARIFF_SGD_PER_KWH, 2),
            "per_plug_kwh": {p: round(v, 4) for p, v in per_plug.items()},
            "model": forecast_from_history(ctx) if ctx else None,
        }
    )


@app.get("/api/report/weekly")
def weekly_report():
    """Weekly report: end-of-month prediction, limit/bill outlook, daily check, appliance chart.

    Optional ?day=N picks the report as of day N of this month (default: latest completed week).
    """
    ctx = model_context()
    if ctx is None:
        return not_seeded()
    n = len(ctx["current"])
    if n == 0:
        return {"ok": False, "error": "No completed days this month yet."}, 404
    day = request.args.get("day", type=int) or (n // 7 * 7 or n)
    day = max(1, min(day, n))
    report = sim.weekly_report(day, ctx["current"], ctx["months"], ctx["daily"],
                               ctx["patterns"], ctx["year"], ctx["month"])
    return jsonify({"ok": True, **report})


@app.get("/api/report/monthly")
def monthly_report():
    """Month summary: final (or month-to-date) kWh vs limit, bill, appliances, forecast accuracy.

    `complete` is false until every day of the month is in the history.
    """
    ctx = model_context()
    if ctx is None:
        return not_seeded()
    n = len(ctx["current"])
    if n == 0:
        return {"ok": False, "error": "No completed days this month yet."}, 404
    reports = [sim.weekly_report(d, ctx["current"], ctx["months"], ctx["daily"], ctx["patterns"],
                                 ctx["year"], ctx["month"]) for d in range(7, n + 1, 7)]
    summary = sim.monthly_summary(ctx["current"], ctx["months"], ctx["patterns"], reports,
                                  ctx["year"], ctx["month"])
    return jsonify({"ok": True, **summary})


if __name__ == "__main__":
    # host 0.0.0.0 so the ESP32 on the same Wi-Fi can reach your laptop.
    app.run(host="0.0.0.0", port=5000, debug=True)