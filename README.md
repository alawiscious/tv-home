# TV Home

A household home screen for a Samsung Tizen TV, as a TizenBrew app module: clock, weather, tide times,
a family calendar, continue watching (Samsung's own feed for Netflix, Prime Video and YouTube),
shortcuts, and AdGuard Home stats.

- `app/` the page shown on the TV. It only renders.
- `service/service.js` runs on the TV inside TizenBrew. It launches apps, reads Samsung's continue-watching
  feed, and fetches the household document from the home server.
- `server/home_server.py` runs on a computer on the same network. It resolves every section once and serves
  one document, `/home.json`, to the TV only. Personal settings go in `server/config.local.json` (not in git).

Status: first version, not yet verified on a TV. The continue-watching method and app IDs follow the
open-source tizen-tvhome and AeroTizen projects (MIT).
