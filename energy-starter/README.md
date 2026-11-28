# Home Energy Monitor – starter kit (ESP32-network mode)

The ESP32 hub creates its own Wi-Fi network, **EnergyHub**. The plug nodes, the laptop and your phone all join it. No router, hotspot or internet is needed.

```
plug nodes --POST {"plug","watts"}--> ESP32 hub (192.168.4.1) --POST /api/readings--> Flask on laptop (192.168.4.2)
                                                                                         |  SQLite: store, total, forecast
                                                          phone / laptop browser <--GET /api/latest, /api/forecast (every 3 s)
```

## Folder layout

```
energy-starter/
├── app.py                      # Flask backend + API (unchanged API)
├── templates/index.html        # dashboard
├── static/                     # Bootstrap + Chart.js copies, so the page works offline
│   ├── bootstrap.min.css
│   └── chart.umd.js
├── esp32_hub/esp32_hub.ino     # creates EnergyHub Wi-Fi, forwards readings to Flask
└── esp32_plug/esp32_plug.ino   # one per appliance, sends readings to the hub
```

Keep the folder structure as it is. Arduino needs each `.ino` file inside a folder with the same name, and Flask expects `templates/` and `static/` next to `app.py`.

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
| POST | Flask `/api/readings` | same JSON (from the hub). The server adds the timestamp |
| GET | Flask `/api/latest` | latest watts per plug, plus `online` (seen in the last 15 s) |
| GET | Flask `/api/forecast` | kWh and cost so far this month, projected month-end kWh and cost, kWh per plug |

## About the forecast

The projection is the average power so far multiplied by the length of the month. With only a few minutes of data it jumps around a lot. Record a day or more before the demo, and set `TARIFF_SGD_PER_KWH` in `app.py` to the current SP Group tariff.
