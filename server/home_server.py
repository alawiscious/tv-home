#!/usr/bin/env python3
"""TV Home data service (runs on the Mini).

Data model: ONE document, GET /home.json, with one section per source:
  calendar | weather | adguard | shortcuts
Each section is resolved in exactly one function here and carries
{ok, updated, error}. The TV page only renders; it computes nothing.

Private household data: only the TV's IP and this machine may read it.
Personal settings live in config.local.json (not in git).
"""
import argparse, datetime as dt, importlib.util, json, os, subprocess, sys, threading, time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from zoneinfo import ZoneInfo

BASE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE, "config.local.json")
DEFAULTS = {
    "timezone": "America/Toronto",
    "weather": {"label": "Toronto", "latitude": 43.65, "longitude": -79.38},
    "calendar": {"address_command": [], "days": 4, "max_events": 9},
    "adguard": {"watchdog": "", "host": ""},
    "tides": {"label": "Tides", "station_id": "", "station_name": "", "timezone": "America/Moncton", "count": 4},
    "heartbeat": "",
    "shortcuts": [
        {"title": "FlixTor TV", "sub": "TizenBrew", "kind": "module", "module": "FlixTor TV"},
        {"title": "TizenTube", "sub": "TizenBrew", "kind": "module", "module": "TizenTube"},
        {"title": "Netflix", "sub": "App", "kind": "app", "app": "netflix"},
        {"title": "Prime Video", "sub": "App", "kind": "app", "app": "prime"},
        {"title": "YouTube", "sub": "App", "kind": "app", "app": "youtube"},
    ],
}
WMO = {0: "Clear", 1: "Mostly clear", 2: "Partly cloudy", 3: "Cloudy", 45: "Fog", 48: "Fog",
       51: "Light drizzle", 53: "Drizzle", 55: "Drizzle", 56: "Freezing drizzle", 57: "Freezing drizzle",
       61: "Light rain", 63: "Rain", 65: "Heavy rain", 66: "Freezing rain", 67: "Freezing rain",
       71: "Light snow", 73: "Snow", 75: "Heavy snow", 77: "Snow grains", 80: "Showers", 81: "Showers",
       82: "Heavy showers", 85: "Snow showers", 86: "Snow showers", 95: "Thunderstorm",
       96: "Thunderstorm", 99: "Thunderstorm"}


def load_config():
    cfg = json.loads(json.dumps(DEFAULTS))
    try:
        with open(CONFIG_PATH) as f:
            local = json.load(f)
        for k, v in local.items():
            if isinstance(v, dict) and isinstance(cfg.get(k), dict):
                cfg[k].update(v)
            else:
                cfg[k] = v
    except FileNotFoundError:
        pass
    return cfg


CFG = load_config()
TZ = ZoneInfo(CFG["timezone"])


def now():
    return dt.datetime.now(TZ)


def http_json(url, timeout=12):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "tv-home"}), timeout=timeout) as r:
        return json.load(r)


# ---- weather ---------------------------------------------------------------
def resolve_weather():
    w = CFG["weather"]
    url = ("https://api.open-meteo.com/v1/forecast?latitude=%s&longitude=%s"
           "&current=temperature_2m,apparent_temperature,weather_code,is_day"
           "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max"
           "&timezone=%s&forecast_days=4") % (w["latitude"], w["longitude"], CFG["timezone"].replace("/", "%2F"))
    j = http_json(url)
    cur, d = j["current"], j["daily"]
    days = []
    for i, day in enumerate(d["time"]):
        date = dt.date.fromisoformat(day)
        days.append({"day": "Today" if i == 0 else date.strftime("%a"), "code": d["weather_code"][i],
                     "text": WMO.get(d["weather_code"][i], ""), "high": round(d["temperature_2m_max"][i]),
                     "low": round(d["temperature_2m_min"][i]), "precip": d["precipitation_probability_max"][i]})
    return {"label": w["label"], "temp": round(cur["temperature_2m"]), "feels": round(cur["apparent_temperature"]),
            "code": cur["weather_code"], "text": WMO.get(cur["weather_code"], ""), "is_day": bool(cur["is_day"]),
            "days": days}


# ---- AdGuard (through the watchdog's own access path: one way in) -----------
_watchdog = None


def watchdog():
    global _watchdog
    if _watchdog is None:
        spec = importlib.util.spec_from_file_location("adguard_watchdog", CFG["adguard"]["watchdog"])
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _watchdog = mod
    return _watchdog


def resolve_adguard():
    if not CFG["adguard"]["watchdog"]:
        raise RuntimeError("AdGuard access not configured")
    j = watchdog().get_json(CFG["adguard"]["host"], "/control/stats")
    if not isinstance(j, dict) or "num_dns_queries" not in j:
        raise RuntimeError("AdGuard did not answer")
    total, blocked = int(j["num_dns_queries"]), int(j["num_blocked_filtering"])
    top = []
    for row in (j.get("top_blocked_domains") or [])[:5]:
        for name, count in row.items():
            top.append({"domain": name, "count": int(count)})
    hours = int(j.get("time_units") == "hours" and len(j.get("dns_queries") or []) or 0)
    return {"queries": total, "blocked": blocked, "percent": round(100 * blocked / total, 1) if total else 0,
            "window_hours": hours or None, "top": top}


# ---- calendar ---------------------------------------------------------------
_ics_url, _ics_retry_at = None, 0


def calendar_url():
    """Read the private calendar address from the password manager once per process (request budget)."""
    global _ics_url, _ics_retry_at
    if _ics_url:
        return _ics_url
    if time.time() < _ics_retry_at:  # the password manager has a daily read budget: ask hourly at most
        raise RuntimeError("calendar address not saved yet")
    _ics_retry_at = time.time() + 3600
    c = CFG["calendar"]
    if not c["address_command"]:  # a command that prints the private iCal address (kept in a password manager)
        raise RuntimeError("calendar not configured")
    r = subprocess.run(c["address_command"], capture_output=True, text=True, timeout=40)
    url = r.stdout.strip()
    if r.returncode != 0 or not url.startswith("https://"):
        raise RuntimeError("calendar address not saved yet")
    _ics_url = url
    return url


def resolve_calendar():
    import icalendar, recurring_ical_events
    c = CFG["calendar"]
    with urllib.request.urlopen(calendar_url(), timeout=20) as r:
        cal = icalendar.Calendar.from_ical(r.read())
    start = now().replace(hour=0, minute=0, second=0, microsecond=0)
    end = start + dt.timedelta(days=c["days"])
    out = []
    for ev in recurring_ical_events.of(cal).between(start, end):
        s, e = ev["DTSTART"].dt, (ev.get("DTEND").dt if ev.get("DTEND") else None)
        all_day = not isinstance(s, dt.datetime)
        if all_day:
            sdt = dt.datetime.combine(s, dt.time(), TZ)
            edt = dt.datetime.combine(e, dt.time(), TZ) if e else sdt + dt.timedelta(days=1)
        else:
            sdt = s.astimezone(TZ) if s.tzinfo else s.replace(tzinfo=TZ)
            edt = (e.astimezone(TZ) if e.tzinfo else e.replace(tzinfo=TZ)) if e else sdt
        if edt <= now() and not all_day:
            continue
        out.append({"title": str(ev.get("SUMMARY", "Busy")), "start": sdt.isoformat(), "end": edt.isoformat(),
                    "all_day": all_day, "where": str(ev.get("LOCATION", "") or "")})
    out.sort(key=lambda x: (x["start"][:10], not x["all_day"], x["start"]))
    today = now().date()
    for x in out:
        d = dt.date.fromisoformat(x["start"][:10])
        d = max(d, today)
        x["day"] = "Today" if d == today else "Tomorrow" if d == today + dt.timedelta(days=1) else d.strftime("%A")
        x["time"] = "All day" if x["all_day"] else dt.datetime.fromisoformat(x["start"]).strftime("%-I:%M %p").lower()
    total = len(out)
    return {"events": out[:c["max_events"]], "total": total, "shown": min(total, c["max_events"]), "days": c["days"]}


# ---- tides (Canadian Hydrographic Service predictions, high and low water) ----
def resolve_tides():
    t = CFG["tides"]
    if not t["station_id"]:
        raise RuntimeError("tide station not chosen yet")
    tz = ZoneInfo(t["timezone"])
    utc = dt.datetime.now(dt.timezone.utc)
    fmt = "%Y-%m-%dT%H:%M:%SZ"
    rows = http_json("https://api-iwls.dfo-mpo.gc.ca/api/v1/stations/%s/data?time-series-code=wlp-hilo&from=%s&to=%s"
                     % (t["station_id"], (utc - dt.timedelta(hours=14)).strftime(fmt),
                        (utc + dt.timedelta(hours=60)).strftime(fmt)), timeout=20)
    pts = sorted((dt.datetime.fromisoformat(r["eventDate"].replace("Z", "+00:00")), float(r["value"])) for r in rows)
    if len(pts) < 2:
        raise RuntimeError("tide service returned %d predictions" % len(pts))
    # Every turn of the tide in the fetched window, past ones included, so the page can draw
    # the curve around "now"; `events` stays the upcoming ones only.
    marks, today = [], dt.datetime.now(tz).date()
    for i, (when, height) in enumerate(pts):
        other = pts[i - 1][1] if i else pts[i + 1][1]
        local = when.astimezone(tz)
        d = local.date()
        marks.append({"kind": "High" if height > other else "Low", "height_m": round(height, 1),
                      "time": local.strftime("%-I:%M %p").lower(), "at": local.isoformat(),
                      "epoch": int(when.timestamp()), "past": when <= utc,
                      "day": "Today" if d == today else local.strftime("%a")})
    # Predicted height every 15 minutes, 6 h back to 30 h ahead: [seconds since 1970, metres].
    series = http_json("https://api-iwls.dfo-mpo.gc.ca/api/v1/stations/%s/data?time-series-code=wlp&from=%s&to=%s"
                       "&resolution=FIFTEEN_MINUTES"
                       % (t["station_id"], (utc - dt.timedelta(hours=6)).strftime(fmt),
                          (utc + dt.timedelta(hours=30)).strftime(fmt)), timeout=20)
    curve = sorted([int(dt.datetime.fromisoformat(r["eventDate"].replace("Z", "+00:00")).timestamp()),
                    round(float(r["value"]), 2)] for r in series)
    if len(curve) < 100:
        raise RuntimeError("tide service returned %d curve points" % len(curve))
    return {"label": t["label"], "station": t["station_name"], "timezone_note": "Atlantic time",
            "events": [m for m in marks if not m["past"]][:t["count"]], "marks": marks, "curve": curve}


def resolve_shortcuts():
    return {"items": CFG["shortcuts"]}


# ---- cache: each section refreshes on its own clock; failures keep the last good value, marked stale
SECTIONS = {"weather": (resolve_weather, 900), "adguard": (resolve_adguard, 300),
            "calendar": (resolve_calendar, 600), "tides": (resolve_tides, 1800), "shortcuts": (resolve_shortcuts, 60)}
_cache, _lock = {}, threading.Lock()


def refresh(name):
    fn, _ = SECTIONS[name]
    stamp = now().isoformat(timespec="seconds")
    try:
        data = fn()
        entry = dict(data, ok=True, updated=stamp, error=None)
    except Exception as e:  # keep last good data, say it is stale
        with _lock:
            old = _cache.get(name, {})
        entry = dict(old, ok=False, error=str(e)[:200], checked=stamp)
        entry.setdefault("updated", None)
    entry["_at"] = time.time()
    with _lock:
        _cache[name] = entry


_busy = set()


def _run(name):
    try:
        refresh(name)
    finally:
        with _lock:
            _busy.discard(name)


def loop():
    """Each source refreshes in its own thread, so a slow one never holds up the others."""
    while True:
        if CFG["heartbeat"]:
            try:
                with open(CFG["heartbeat"], "w") as f:
                    f.write(now().isoformat(timespec="seconds"))
            except OSError:
                pass
        for name, (_, ttl) in SECTIONS.items():
            with _lock:
                last = _cache.get(name, {})
                wait = ttl if last.get("ok", True) else min(ttl, 120)  # a failed source is retried sooner
                due = name not in _busy and time.time() - last.get("_at", 0) >= wait
                if due:
                    _busy.add(name)
            if due:
                threading.Thread(target=_run, args=(name,), daemon=True).start()
        time.sleep(15)


def document():
    with _lock:
        doc = {k: {a: b for a, b in v.items() if a != "_at"} for k, v in _cache.items()}
    doc["generated"] = now().isoformat(timespec="seconds")
    doc["app"] = app_stamp()
    return doc


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATIC = {"/app/home.js": "application/javascript; charset=utf-8", "/app/home.css": "text/css; charset=utf-8",
          "/service/service.js": "application/javascript; charset=utf-8"}


def app_stamp():
    """Changes whenever the screen's own files do; the page reloads itself when it sees a new one."""
    return "-".join(str(int(os.path.getmtime(os.path.join(ROOT, p.lstrip("/"))))) for p in ("/app/home.js", "/app/home.css"))


class Handler(BaseHTTPRequestHandler):
    allowed = set()

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s %s\n" % (now().isoformat(timespec="seconds"), self.client_address[0], fmt % args))

    def do_GET(self):
        if self.client_address[0] not in self.allowed:
            self.send_response(403); self.end_headers(); return
        path = self.path.split("?")[0]
        if path == "/home.json":
            body, ctype = json.dumps(document()).encode(), "application/json"
        elif path == "/health":
            doc = document()
            body = json.dumps({k: {"ok": v.get("ok"), "updated": v.get("updated"), "error": v.get("error")}
                               for k, v in doc.items() if isinstance(v, dict)}).encode()
            ctype = "application/json"
        elif path in STATIC:
            # The screen's own code, read fresh each time so an edit is live on the next launch.
            with open(os.path.join(ROOT, path.lstrip("/")), "rb") as fh:
                body = fh.read()
            ctype = STATIC[path]
        else:
            self.send_response(404); self.end_headers(); return
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bind", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=8776)
    ap.add_argument("--allow", action="append", default=[], help="client IP allowed to read (repeatable)")
    ap.add_argument("--once", action="store_true", help="resolve every section once, print, exit")
    a = ap.parse_args()
    if a.once:
        for name in SECTIONS:
            refresh(name)
        print(json.dumps(document(), indent=1))
        return
    Handler.allowed = set(a.allow) | {"127.0.0.1"}
    threading.Thread(target=loop, daemon=True).start()
    ThreadingHTTPServer((a.bind, a.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
