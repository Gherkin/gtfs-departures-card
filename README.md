# GTFS Bus Cards

Two small dashboard cards for the [gtfs2](https://github.com/vingerha/gtfs2) Home Assistant integration:

- **`custom:gtfs-departures-card`**: the next departures from a gtfs2 route sensor's origin stop, with live departure times, delay, countdown, and the (estimated) arrival at the destination stop. Soonest bus first.
- **`custom:gtfs-vehicle-map-card`**: a map of the vehicles serving those same departures.

Plain JavaScript in one file, no dependencies, no build step, no network requests of its own. The map card renders Home Assistant's built-in map card. Feed data is HTML-escaped before rendering.

## Requirements

- A gtfs2 route sensor (start/end stop) with real-time enabled.
- For the map: entities with `latitude`, `longitude` and `trip_id` attributes for each vehicle. gtfs2 writes vehicle positions to a GeoJSON file, so you turn them into entities yourself (e.g. a REST sensor reading `/local/gtfs2/<route>_<direction>.json` plus template sensors). The map card picks the entities whose `trip_id` matches one of the route sensor's `next_departures_trips`, so it shows exactly the buses in the departures list.

## Install

**HACS / Marketplace (custom repository):** add this repository's URL with the category **Dashboard** (HACS may call it "Plugin" or "Lovelace"), install **GTFS Bus Cards**, and reload the browser.

**Manual:** copy `dist/gtfs-departures-card.js` to `config/www/`, then add `/local/gtfs-departures-card.js` as a **JavaScript module** under Settings → Dashboards → ⋮ → Resources.

## Configuration

### Departures

```yaml
type: custom:gtfs-departures-card
entity: sensor.hall_gtfs_work_bus_route_work_bus_route
title: Buss 6
max_rows: 5
```

| Option | Default | Description |
|---|---|---|
| `entity` | required | gtfs2 route sensor |
| `title` | route short name | Card title; `""` hides it |
| `max_rows` | `5` | Number of departures |
| `origin_name` / `destination_name` | from the sensor | Override the stop names in the header |
| `stale_after` | `300` | Seconds after which realtime data is ignored and the timetable is shown |
| `show_vehicle_marker` | `true` | Show a map-marker icon on departures whose bus has a live position |

**About the times**

- **Departure**: the live time when gtfs2 has fresh realtime data for that trip (green, with `+N`/`−N min` delay), otherwise the timetable time.
- **Arrival**: gtfs2 only has realtime data for the origin stop, so a `~` arrival is the timetable arrival shifted by the current delay. Without a delay it is the timetable time.
- gtfs2 lists realtime departures without trip IDs. The card matches each one to its trip via *realtime − delay = scheduled* (±90 s).

### Vehicle map

```yaml
type: custom:gtfs-vehicle-map-card
entity: sensor.hall_gtfs_work_bus_route_work_bus_route
```

| Option | Default | Description |
|---|---|---|
| `entity` | required | gtfs2 route sensor (used to find the vehicles) |
| `fit` | `next` | What to frame: `next` = home + the bus serving the soonest departure, `all` = home + all buses, `none` = leave the view alone |
| `min_zoom` / `max_zoom` | `11` / `16` | Limits for the fitted zoom. The view uses the closest zoom that fits, within these limits |
| `show_home` | `true` | Show `zone.home` and include your home location (from HA's settings) in the fit |
| `vehicles` | auto | Explicit list of vehicle entities instead of matching by `trip_id` |
| `extra_entities` | `[]` | More entities to show (not part of the fit) |
| `stale_after` | `300` | Seconds after which realtime data is ignored when picking the "next" bus |
| `title` | none | Card title |
| `aspect_ratio` | `16:9` | Passed to the built-in map card |
| `theme_mode` | HA default | `auto`, `light` or `dark` |
| `debug` | `false` | Log the map plan (which entities are in focus, zoom cap) to the browser console |

All matching buses are shown; `fit` only decides the framing. It uses the built-in map card's documented options only: the framed entities get `focus: true`, the rest `focus: false`, `default_zoom` is set to `max_zoom` (the fit never zooms in further), `fit_zones` lets the home zone count, and `auto_fit` follows the moving bus (so the view re-centers on each position update).

The built-in map card has no minimum zoom. The card therefore checks beforehand whether home and the bus fit at `min_zoom` or closer; if not, home is left out of the focus and the bus is shown on its own at `min_zoom`.

The map pins are labelled by the built-in map card with the initials of each entity's name, so names like "Linje 6 A" give `L6A`.

## Development

Tests cover the data handling (trip matching, delays, sorting, stale data, escaping) and need only Node.js:

```bash
cat dist/gtfs-departures-card.js test/test.js | node
# without node installed, any container with node works, e.g.:
cat dist/gtfs-departures-card.js test/test.js | docker run --rm -i node:lts-alpine node
```

## License

MIT
