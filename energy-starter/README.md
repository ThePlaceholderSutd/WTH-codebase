# tamagot-GPT – starter kit (ESP32-network mode)

The ESP32 hub creates its own Wi-Fi network, **EnergyHub**. The plug nodes, the laptop and your phone all join it. No router, hotspot or internet is needed.

```
plug nodes --POST {"plug","watts"}--> ESP32 hub (192.168.4.1) --POST /api/readings--> Flask on laptop (192.168.4.2)
                                                                                         |  SQLite: store, total, forecast
                                                          phone / laptop browser <--GET /api/latest, /api/forecast (every 3 s)
```

## Folder layout

```
energy-starter/
├── app.py                      # Flask backend + API
├── model/
│   ├── simulate_usage.py       # prediction model (run it to regenerate simulation.json)
│   ├── engine.py               # app-facing layer: model + today's live readings
│   ├── history_db.py           # seeds the synthetic history into SQLite
│   ├── extract_baselines.py    # one-off: builds baselines.json from the planning-area GeoJSON
│   ├── baselines.json          # monthly kWh limit per planning area / flat type
│   └── simulation.json         # precomputed demo output (reference)
├── templates/
│   ├── base.html               # shared layout: header, nav tabs (Overview/Daily/Weekly/Monthly)
│   ├── index.html              # Overview: live snapshot
│   ├── settings.html           # Settings: planning area + flat type (first visit lands here)
│   └── period.html             # Daily/Weekly/Monthly dashboards (one template, `page` picks the view)
└── static/                     # no CDN, so pages work offline on the ESP32 network
    ├── app.css                 # shared design system for every page
    ├── common.js               # shared helpers (formatting, fetch, live badge, pixel icons, mood sprites, usage table)
    ├── dashboard.js            # daily/weekly/monthly logic + canvas chart
    ├── model_report.js         # model prediction card on the period pages
    └── fonts/                  # Pixelify Sans + VT323 (OFL), self-hosted
```

`energy.db` (SQLite) is created next to `app.py` on first run and is not tracked.

The ESP32 sketches (`esp32_hub.ino`, the plug sketches and the LCD sketch) are not kept in this repo. Arduino needs each `.ino` file inside a folder with the same name, and Flask expects `templates/` and `static/` next to `app.py`.

## 1. First-time ESP32 setup (~20 min)

1. Install the **Arduino IDE 2.x**.
2. **File → Preferences → Additional boards manager URLs**, then paste:
   `https://espressif.github.io/arduino-esp32/package_esp32_index.json`
3. **Tools → Board → Boards Manager**, then search "esp32" and install **esp32 by Espressif Systems**.
4. Plug in the ESP32. Choose **Tools → Board → ESP32 Dev Module** (or your exact board) and **Tools → Port**.
   - No port shows up? Install the USB driver for your board's chip (CP210x or CH340).
5. Check it works: **File → Examples → 01.Basics → Blink**, then Upload. Some boards need you to hold the **BOOT** button while "Connecting…" appears.

`WiFi`, `WebServer` and `HTTPClient` come with the ESP32 package, so there are no extra libraries to install.

## 2. Start the hub (test mode)

1. Open `esp32_hub/esp32_hub.ino` and upload it. Leave `FAKE_PLUGS = true` for now.
2. Open **Tools → Serial Monitor** at **115200 baud**. You should see `EnergyHub up. Hub IP: 192.168.4.1`.

## 3. Connect the laptop and run Flask

1. Join the laptop to the **EnergyHub** Wi-Fi network (password `demo12345`). Your OS may warn that the network has no internet. That's expected, so stay connected.
2. Find the laptop's IP address. On Windows, run `ipconfig` and look for the IPv4 Address. On a Mac, run `ipconfig getifaddr en0`. It's usually `192.168.4.2`.
   - If it's different, change `FLASK_URL` in `esp32_hub.ino` and upload again.
3. Run the app:
   ```bash
   pip install flask
   python app.py
   ```
   Allow Python through the firewall if your OS asks. On Windows, allow it on "Private networks".
4. The Serial Monitor should now show `-> Flask ... : HTTP 200` lines. Open `http://localhost:5000` and you'll see 3 fake plugs updating live.

## 4. Open it on your phone

Join the phone to **EnergyHub** and open `http://192.168.4.2:5000` (your laptop's IP). If the phone shows a "no internet" prompt, choose to stay connected. Otherwise it may quietly switch to mobile data and the page won't load.

## 5. Add real plug nodes

1. Open `esp32_plug/esp32_plug.ino`, set a unique `PLUG_NAME` (for example `"kettle"`), and upload it to a second ESP32 board.
2. Its Serial Monitor should show `... -> hub HTTP 200`.
3. Set `FAKE_PLUGS = false` in the hub sketch and upload it again.
4. Replace `readWatts()` in the plug sketch with real sensor code. For mains appliances, use an enclosed power-meter module such as a **PZEM-004T v3** (with the `PZEM004Tv30` library). **Do not wire 230 V mains on a breadboard.**

## Limits to know

- An ESP32 access point allows **4 devices by default** (laptop + phone + 2 plugs). For more plugs, use `WiFi.softAP(AP_SSID, AP_PASS, 1, 0, 8);`, which raises the limit to 8. Up to 10 is possible, but it gets less reliable.
- The hub forwards each reading as it arrives. If the laptop is off, readings are dropped and plugs see HTTP 502. That's fine for a demo.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Hub shows `HTTP -1` | Laptop isn't on EnergyHub, wrong `FLASK_URL` IP, `app.py` isn't running, or the firewall is blocking port 5000 |
| Plug shows `HTTP -1` | Plug isn't joined (check the SSID/password) or the hub is off |
| Plug shows `HTTP 502` | Hub got the reading but couldn't reach Flask (see the hub row) |
| Dashboard has no styling | `static/` folder is missing or not next to `app.py` |
| Phone can't load the page | Phone switched to mobile data. Turn mobile data off or choose "stay connected" |

## API

| Method | Path | Body / returns |
| --- | --- | --- |
| POST | hub `/reading` | `{"plug":"fridge","watts":90.2}` (from plug nodes) |
| POST | Flask `/api/readings` | same JSON (from the hub), or the phone-page payload `{"appliance":"AC","watts":1150,"state":"on"}` (`state` `"off"` is stored as 0 W). The server adds the timestamp |
| GET | Flask `/api/latest` | latest watts per plug, plus `online` (seen in the last 15 s) |
| GET / POST | Flask `/api/settings` | GET: saved household + area/flat-type options. POST `{"area":"PUNGGOL","flat_type":"four_rm"}` (`one_to_two_rm`, `three_rm`, `four_rm`, `five_rm_exec`) |
| GET | Flask `/api/forecast` | month-to-date and projected kWh/cost, 80% range, limit, % used, exceed probability, crossing date, `mood`/`led`/`buzzer`, bill vs last months, running cost per hour, kWh per plug (month and today), `days` (every day of the month: actual kWh where known, projected kWh for the rest), `last_month_kwh` |
| GET | Flask `/api/report/daily` | today so far vs a usual day for this weekday, per-appliance kWh/cost/watts, `hourly` kWh for each hour so far (plugs + estimated background), last 7 days' check, insights |
| GET | Flask `/api/report/weekly?week=N` | the model's weekly report for a completed week (default: latest). Same shape as `weekly_reports[i]` in `model/simulation.json` |
| GET | Flask `/api/report/monthly` | the model's monthly summary over the completed days so far (`complete: false` until month end; an unfinished month is judged on the same live projection as `/api/forecast`) + `history_months`. Same shape as `monthly_summary` in `model/simulation.json` |

The pages `/daily`, `/weekly` and `/monthly` (also `/daily.html` etc.) render `templates/period.html` (Flask passes `page`). It uses `static/dashboard.js`, which polls `/api/forecast` and `/api/report/daily` every 5 s and the page's own `/api/report/weekly` or `/monthly` every minute. Household settings (planning area + flat type) are on `/settings`, which uses `/api/settings`; until a household is saved, every dashboard redirects there.

**3 sensors + rooms:** the household has 3 smart-plug sensors: **Aircon, Fridge and TV**. Plug names are matched to them (`AC`/`aircon` → Aircon, `fridge` → Fridge, `tv` → TV); readings from any other plug name are stored but ignored by the dashboards and the model. Everything else in the home has no sensor and is modelled per room: **Room 1 … Room N**, where N comes from the flat type chosen in Settings (1-2 room → 2, 3 room → 3, 4 room → 4, 5 room / Exec → 5). Room usage is synthetic history, and today's room usage is estimated from each room's usual daily kWh. The sensors and rooms are fixed by the flat type; there is no way to add plugs from the dashboard.

## About the forecast

The forecast comes from the prediction model in `model/` and runs in **hybrid** mode:

- On first visit the dashboard asks for the planning area and flat type. The monthly **limit** is that average from `baselines.json` (it falls back to the area average, marked "estimate", when there's no figure for that flat type).
- The household **before today is synthetic**. The model generates 2 months of seeded history (Sep–Oct 2026) and Nov 1–27, scaled to the chosen flat type. The calendar is pinned to the model's "today", 28 Nov 2026.
- **Today is real**: kWh from the plug readings since midnight, plus an estimated untracked background load (kitchen, misc).
- Projection = month so far + the rest of today at the **current** live draw + the remaining days at the learned weekday average × this month's trend. Switching an appliance on or off changes the projection and mood on the next refresh.
- Mood: projected/limit < 0.90 happy, < 1.00 neutral, < 1.10 worried, otherwise angry. It's also angry, with `buzzer: true`, once the limit is actually crossed.

The tariff (`TARIFF_SGD_PER_KWH` in `model/simulate_usage.py`) is the SP Group Q4 2026 rate including GST.

**Hub / phone page:** re-send each appliance's current state at least every 10 s, not only when it changes. Otherwise the plug shows offline after 15 s, and gaps longer than 60 s are not counted as energy.
