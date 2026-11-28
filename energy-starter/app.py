"""Home energy monitor - Flask backend.

ESP32 hubs POST readings to /api/readings; the dashboard polls /api/latest
and /api/forecast. Data is stored in a local SQLite file (energy.db).

Run:  python app.py   (listens on all interfaces, port 5000)
"""
import calendar
import datetime as dt
import sqlite3
import time

from flask import Flask, jsonify, render_template, request

DB = "energy.db"
TARIFF_SGD_PER_KWH = 0.2727  # Update to the current SP Group tariff before demo day.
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


@app.get("/api/forecast")
def forecast():
    """Energy used this month so far, and a naive projection to month end.

    Projection = average power observed so far x total seconds in the month.
    With only minutes of data this is noisy; replace with a smarter model
    (e.g. per-hour-of-day averages) once you have a few days of history.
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

    return jsonify(
        {
            "tariff": TARIFF_SGD_PER_KWH,
            "kwh_so_far": round(kwh_so_far, 4),
            "cost_so_far": round(kwh_so_far * TARIFF_SGD_PER_KWH, 2),
            "projected_kwh": round(projected_kwh, 1),
            "projected_cost": round(projected_kwh * TARIFF_SGD_PER_KWH, 2),
            "per_plug_kwh": {p: round(v, 4) for p, v in per_plug.items()},
        }
    )


if __name__ == "__main__":
    # host 0.0.0.0 so the ESP32 on the same Wi-Fi can reach your laptop.
    app.run(host="0.0.0.0", port=5000, debug=True)
