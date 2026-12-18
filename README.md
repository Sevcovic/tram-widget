# Tram Widget

macOS desktop widget with live departures from any Prague (PID) stop: timetable time, real time and delay, plus a little tram that pulls into the stop on every refresh.

- **Data:** Golemio `GET /v2/pid/departureboards?ids=<platform>` (free API key from api.golemio.cz, stored in the app group, never in code)
- **Stops:** bundled index built from PID open data by `tools/build_stops.py` (also used by the website's stop picker)
- **Live vs. timetable:** a departure counts as live only once Golemio reports `last_stop`; before that it shows "no GPS yet"
- **Widget refresh:** requested every 5 min (macOS decides), countdown recomputed every minute, ↻ refreshes now

## Build it yourself

1. `brew install xcodegen`
2. In `project.yml` change `DEVELOPMENT_TEAM` and `BUNDLE_PREFIX` (the two ▶ lines)
3. `xcodegen generate && open TramWidget.xcodeproj`, then Run
4. In the app: pick your stop, paste your Golemio key, then add the widget (right-click desktop → Edit Widgets)

Refresh the stop index: download https://data.pid.cz/stops/json/stops.json to `tools/data-raw/` and run
`python3 tools/build_stops.py tools/data-raw/stops.json site/public/stops.json App/Resources/stops.json`.

## Website and keyless API (`site/`)

`site/` is a Cloudflare Worker with static assets: `site/public` is the website (tram-widget.petrbuild.app), and `site/src/worker.js` answers `/api/*` so clients without a Golemio key (the Claude iPhone widget) can show departures. The key lives only in the Worker secret `GOLEMIO_API_KEY`.

- `GET /api/departures?stop=U906Z3P` (up to 4 ids, comma-separated) → `{ name, stops: [{id, name, platform, mode}], fetchedAt, departures: [{ line, headsign, stop, platform, scheduled, predicted, delay, live }] }`, next 10, times in ISO UTC. `predicted` and `delay` (seconds) are `null` until the vehicle is live (Golemio reports `last_stop`), same rule as the app.
- `GET /api/nearest?lat=50.08&lon=14.42&mode=t&limit=5` → nearest platforms with distance in metres. Coordinates are rounded to ~100 m and never logged.
- Protection: each set of stop ids is cached 20 s (Cache API), ids must exist in `site/src/stops-index.json`, cache misses are rate-limited to 30/min per IP, CORS `*` for GET only. Upstream errors are not passed through.

`site/src/stops-index.json` is written by `tools/build_stops.py` together with `stops.json`.

Run locally: put `GOLEMIO_API_KEY=...` in `site/.dev.vars` (gitignored, see `.dev.vars.example`), then `cd site && npx wrangler dev`.
Production key: `cd site && npx wrangler secret put GOLEMIO_API_KEY`. Deploy: `tools/build_site.sh`, then `cd site && npx wrangler deploy`.
