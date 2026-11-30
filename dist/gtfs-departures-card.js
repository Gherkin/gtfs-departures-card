/*
 * GTFS Bus Cards for Home Assistant
 *
 *   custom:gtfs-departures-card   upcoming departures for a gtfs2 route sensor
 *   custom:gtfs-vehicle-map-card  map of the vehicles serving those departures
 *
 * Plain JavaScript, no dependencies, no build step. The map card renders
 * Home Assistant's own built-in map card.
 *
 * License: MIT
 */

const GTFS_BUS_CARDS_VERSION = "0.3.1";

/* ------------------------------------------------------------------ */
/* Pure data helpers (no DOM). Tested by test/test.js.                 */
/* ------------------------------------------------------------------ */

const GTFS_MATCH_TOLERANCE_MS = 90 * 1000;

function gtfsParseTime(value) {
  if (value === null || value === undefined || value === "" || value === "-") return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

/**
 * Turn the attributes of a gtfs2 route sensor into departure rows.
 *
 * gtfs2 exposes parallel lists for the next scheduled trips
 * (next_departures, next_departures_trips,
 * next_departures_destination_arrival_times) and a separate, shorter list of
 * realtime departures with their delays (next_departures_realtime,
 * next_delays_realtime). The realtime lists carry no trip id, so each realtime
 * entry is matched to the scheduled departure it belongs to by
 * realtime - delay = scheduled (within a tolerance).
 *
 * gtfs2 has no realtime arrival at the destination; the estimate is the
 * scheduled arrival shifted by the current delay at the origin.
 */
function gtfsBuildDepartures(attrs, nowMs, opts = {}) {
  const maxRows = opts.maxRows ?? 5;
  const staleAfterMs = (opts.staleAfterSeconds ?? 300) * 1000;
  const graceMs = (opts.graceSeconds ?? 30) * 1000;

  const a = attrs || {};
  const sched = Array.isArray(a.next_departures) ? a.next_departures : [];
  const trips = Array.isArray(a.next_departures_trips) ? a.next_departures_trips : [];
  const arrivals = Array.isArray(a.next_departures_destination_arrival_times)
    ? a.next_departures_destination_arrival_times : [];
  const rtTimes = Array.isArray(a.next_departures_realtime) ? a.next_departures_realtime : [];
  const rtDelays = Array.isArray(a.next_delays_realtime) ? a.next_delays_realtime : [];

  const rtUpdated = gtfsParseTime(a.gtfs_rt_updated_at);
  const rtFresh = rtUpdated !== null && nowMs - rtUpdated <= staleAfterMs;

  const rows = sched.map((s, i) => {
    const scheduled = gtfsParseTime(s);
    const arrival = gtfsParseTime(arrivals[i]);
    return {
      tripId: trips[i] !== undefined ? String(trips[i]) : null,
      line: a.route_route_short_name && a.route_route_short_name !== "None"
        ? String(a.route_route_short_name) : "",
      scheduledDeparture: scheduled,
      scheduledArrival: arrival,
      realtimeDeparture: null,
      delaySeconds: null,
      live: false,
    };
  }).filter((r) => r.scheduledDeparture !== null);

  if (rtFresh) {
    const used = new Set();
    rtTimes.forEach((rt, k) => {
      const rtMs = gtfsParseTime(rt);
      const delay = Number(rtDelays[k]);
      if (rtMs === null || !Number.isFinite(delay)) return;
      const target = rtMs - delay * 1000;
      let best = -1;
      let bestDiff = Infinity;
      rows.forEach((r, j) => {
        if (used.has(j)) return;
        const diff = Math.abs(r.scheduledDeparture - target);
        if (diff < bestDiff) { bestDiff = diff; best = j; }
      });
      if (best >= 0 && bestDiff <= GTFS_MATCH_TOLERANCE_MS) {
        used.add(best);
        rows[best].realtimeDeparture = rtMs;
        rows[best].delaySeconds = delay;
        rows[best].live = true;
      }
    });
  }

  for (const r of rows) {
    r.departure = r.realtimeDeparture ?? r.scheduledDeparture;
    r.arrival = r.scheduledArrival === null ? null
      : r.scheduledArrival + (r.live ? r.delaySeconds * 1000 : 0);
    r.arrivalEstimated = r.live && r.delaySeconds !== 0;
  }

  return rows
    .filter((r) => r.departure >= nowMs - graceMs)
    .sort((x, y) => x.departure - y.departure)
    .slice(0, maxRows);
}

/**
 * Index of the trip in tripIds that a vehicle's trip_id refers to, or -1.
 *
 * Home Assistant templates turn numeric-looking strings into numbers, so a
 * template sensor's trip_id "33010100242766337" arrives in the browser as a
 * JavaScript number, rounded to 33010100242766336 (beyond 2^53). Numbers are
 * therefore compared after the same rounding; strings are compared exactly.
 */
function gtfsTripIndex(tripIds, tripId) {
  if (tripId === undefined || tripId === null || !Array.isArray(tripIds)) return -1;
  if (typeof tripId === "number") {
    return tripIds.findIndex((t) => Number(t) === tripId);
  }
  const s = String(tripId);
  return tripIds.findIndex((t) => String(t) === s);
}

/**
 * Trip IDs of the departures that have not left the origin stop yet (live
 * time when fresh, timetable otherwise), soonest first.
 */
function gtfsUpcomingTrips(attrs, nowMs, opts = {}) {
  const trips = Array.isArray(attrs?.next_departures_trips) ? attrs.next_departures_trips : [];
  return gtfsBuildDepartures(attrs, nowMs, { ...opts, maxRows: trips.length || 50 })
    .map((r) => r.tripId)
    .filter((t) => t !== null);
}

/** Entities with a position whose trip_id is one of the given trips. */
function gtfsFindVehicleEntities(states, tripIds) {
  const found = [];
  for (const [entityId, st] of Object.entries(states || {})) {
    const at = st && st.attributes;
    if (!at || at.trip_id === undefined || at.trip_id === null) continue;
    if (st.state === "unavailable" || st.state === "unknown") continue;
    if (at.latitude === null || at.longitude === null) continue;
    if (!Number.isFinite(Number(at.latitude)) || !Number.isFinite(Number(at.longitude))) continue;
    if (gtfsTripIndex(tripIds, at.trip_id) >= 0) found.push(entityId);
  }
  return found.sort();
}

/**
 * The vehicle entity serving the soonest upcoming departure that has a
 * position, or null.
 */
function gtfsNextVehicle(states, attrs, nowMs, opts = {}) {
  const trips = Array.isArray(attrs?.next_departures_trips) ? attrs.next_departures_trips : [];
  const vehicles = gtfsFindVehicleEntities(states, trips);
  if (!vehicles.length) return null;
  const rows = gtfsBuildDepartures(attrs, nowMs, { ...opts, maxRows: trips.length || 50 });
  for (const row of rows) {
    const hit = vehicles.find((e) => {
      const i = gtfsTripIndex(trips, states[e].attributes.trip_id);
      return i >= 0 && String(trips[i]) === row.tripId;
    });
    if (hit) return hit;
  }
  return null;
}

/**
 * Center and zoom that fit all points into a map of widthPx x heightPx with
 * paddingPx on each side, using the Web Mercator projection of Leaflet/OSM
 * tiles (256 px per tile). The zoom is the closest integer zoom that fits,
 * clamped to [minZoom, maxZoom]. A single point gets maxZoom.
 */
function gtfsFitView(points, widthPx, heightPx, minZoom, maxZoom, paddingPx = 40) {
  const pts = (points || []).filter((p) => p && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (!pts.length) return null;
  const project = ([lat, lon]) => {
    const s = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180);
    return [(lon + 180) / 360, 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)];
  };
  const unproject = ([x, y]) => {
    const lon = x * 360 - 180;
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
    return [lat, lon];
  };
  const xy = pts.map(project);
  const xs = xy.map((p) => p[0]);
  const ys = xy.map((p) => p[1]);
  const minX = Math.min(...xs); const maxX = Math.max(...xs);
  const minY = Math.min(...ys); const maxY = Math.max(...ys);
  const center = unproject([(minX + maxX) / 2, (minY + maxY) / 2]);

  const w = Math.max(1, widthPx - 2 * paddingPx);
  const h = Math.max(1, heightPx - 2 * paddingPx);
  const dx = maxX - minX;
  const dy = maxY - minY;
  let zoom = maxZoom;
  if (dx > 0 || dy > 0) {
    const zx = dx > 0 ? Math.log2(w / (dx * 256)) : Infinity;
    const zy = dy > 0 ? Math.log2(h / (dy * 256)) : Infinity;
    zoom = Math.floor(Math.min(zx, zy));
  }
  zoom = Math.max(minZoom, Math.min(maxZoom, zoom));
  return { center, zoom };
}

/**
 * Built-in map card configuration for the vehicle map.
 *
 * Uses only documented map card options: entities with `focus` decide the
 * fit, `default_zoom` caps how far the fit zooms in, `fit_zones` lets the
 * home zone count, `auto_fit` follows moving vehicles.
 *
 * The map card has no minimum zoom. If framing home together with the bus
 * would need a zoom below minZoom, home is left out of the focus and the
 * bus is shown on its own at minZoom.
 *
 * p: { vehicles, positions: {entity: [lat, lon]}, nextVehicle, home: [lat, lon] | null,
 *      homeEntity, extra, fit, minZoom, maxZoom, widthPx, heightPx }
 */
function gtfsMapPlan(p) {
  const vehicles = p.vehicles || [];
  const extra = p.extra || [];
  const homeShown = Boolean(p.homeEntity);
  if (p.fit === "none") {
    return {
      mode: "none",
      entities: [
        ...vehicles.map((e) => ({ entity: e })),
        ...(homeShown ? [{ entity: "zone.home", focus: false }] : []),
        ...extra.map((e) => ({ entity: e, focus: false })),
      ],
      auto_fit: false, fit_zones: false, default_zoom: p.maxZoom,
    };
  }
  const focusBuses = p.fit === "all" ? vehicles
    : [p.nextVehicle && vehicles.includes(p.nextVehicle) ? p.nextVehicle : vehicles[0]].filter(Boolean);

  let homeFocus = homeShown && Array.isArray(p.home) && focusBuses.length > 0;
  let mode = homeFocus ? "home+bus" : "bus";
  if (homeFocus) {
    const pts = [...focusBuses.map((e) => p.positions[e]).filter(Boolean), p.home];
    const view = gtfsFitView(pts, p.widthPx, p.heightPx, -Infinity, Infinity);
    if (view && view.zoom < p.minZoom) {
      homeFocus = false;
      mode = "bus (home too far)";
    }
  }
  const defaultZoom = mode === "bus (home too far)" && focusBuses.length === 1 ? p.minZoom : p.maxZoom;
  return {
    mode,
    entities: [
      ...vehicles.map((e) => ({ entity: e, focus: focusBuses.includes(e) })),
      ...(homeShown ? [{ entity: "zone.home", focus: homeFocus }] : []),
      ...extra.map((e) => ({ entity: e, focus: false })),
    ],
    auto_fit: true,
    fit_zones: homeFocus,
    default_zoom: defaultZoom,
  };
}

/** Height for a given width from a map card aspect_ratio ("16:9", "56%", "1.78"). */
function gtfsAspectHeight(widthPx, aspect) {
  const s = String(aspect ?? "16:9").trim();
  let m = s.match(/^(\d+(?:\.\d+)?)\s*[:x]\s*(\d+(?:\.\d+)?)$/);
  if (m) return (widthPx * Number(m[2])) / Number(m[1]);
  m = s.match(/^(\d+(?:\.\d+)?)%$/);
  if (m) return (widthPx * Number(m[1])) / 100;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? widthPx / n : (widthPx * 9) / 16;
}

function gtfsMinutesUntil(ms, nowMs) {
  return Math.round((ms - nowMs) / 60000);
}

/* ------------------------------------------------------------------ */
/* Shared UI helpers                                                   */
/* ------------------------------------------------------------------ */

const GTFS_I18N = {
  sv: {
    departs: "Avgår", arrives: "Framme", now: "nu", min: "min",
    in_min: (n) => `om ${n} min`, early: "tidig", late: "sen",
    live: "Realtid", scheduled: "Enligt tidtabell", estimated: "uppskattad",
    no_departures: "Inga kommande avgångar.",
    no_vehicles: "Ingen buss med position just nu.",
    updated: "Uppdaterad", entity_missing: "Entiteten hittades inte",
    on_map: "Syns på kartan",
  },
  en: {
    departs: "Departs", arrives: "Arrives", now: "now", min: "min",
    in_min: (n) => `in ${n} min`, early: "early", late: "late",
    live: "Live", scheduled: "Scheduled", estimated: "estimated",
    no_departures: "No upcoming departures.",
    no_vehicles: "No bus with a position right now.",
    updated: "Updated", entity_missing: "Entity not found",
    on_map: "Shown on map",
  },
};

function gtfsT(hass) {
  const lang = ((hass && (hass.locale?.language || hass.language)) || "en").slice(0, 2);
  return GTFS_I18N[lang] || GTFS_I18N.en;
}

function gtfsEsc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function gtfsTimeFormatter(hass) {
  const lang = (hass && (hass.locale?.language || hass.language)) || undefined;
  const timeZone = hass?.config?.time_zone || undefined;
  try {
    return new Intl.DateTimeFormat(lang, { hour: "2-digit", minute: "2-digit", timeZone });
  } catch (e) {
    return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
  }
}

function gtfsCleanName(value) {
  return value && value !== "None" ? String(value) : "";
}

/* ------------------------------------------------------------------ */
/* Cards (only defined in a browser)                                   */
/* ------------------------------------------------------------------ */

if (typeof customElements !== "undefined" && typeof HTMLElement !== "undefined") {

  class GtfsDeparturesCard extends HTMLElement {
    setConfig(config) {
      if (!config || !config.entity) throw new Error("entity is required (a gtfs2 route sensor)");
      this._config = {
        max_rows: 5,
        stale_after: 300,
        show_vehicle_marker: true,
        ...config,
      };
      if (!this.shadowRoot) this.attachShadow({ mode: "open" });
      this._render();
    }

    set hass(hass) {
      const prev = this._hass;
      this._hass = hass;
      const id = this._config?.entity;
      const changed = !prev || prev.states[id] !== hass.states[id] || this._vehiclesChanged(prev, hass);
      if (changed) this._render();
    }

    _vehiclesChanged(prev, hass) {
      if (!this._config?.show_vehicle_marker) return false;
      const a = hass.states[this._config.entity]?.attributes;
      const before = gtfsFindVehicleEntities(prev.states, a?.next_departures_trips).join();
      const after = gtfsFindVehicleEntities(hass.states, a?.next_departures_trips).join();
      return before !== after;
    }

    connectedCallback() {
      // Re-render every 30 s so countdowns stay current between state updates.
      this._timer = setInterval(() => this._render(), 30 * 1000);
    }

    disconnectedCallback() {
      clearInterval(this._timer);
    }

    getCardSize() {
      return 2 + (this._config?.max_rows ?? 5);
    }

    getGridOptions() {
      return { columns: 12, min_columns: 6, rows: "auto" };
    }

    static getStubConfig(hass) {
      const id = Object.keys(hass.states).find(
        (e) => e.startsWith("sensor.") && hass.states[e].attributes?.next_departures_trips,
      );
      return { entity: id || "sensor.my_gtfs2_route" };
    }

    _render() {
      if (!this.shadowRoot || !this._config) return;
      const hass = this._hass;
      const t = gtfsT(hass);
      const cfg = this._config;
      const st = hass?.states?.[cfg.entity];

      if (!hass) return;
      if (!st) {
        this.shadowRoot.innerHTML = `${GtfsDeparturesCard.styles}
          <ha-card><div class="msg warn">${gtfsEsc(t.entity_missing)}: ${gtfsEsc(cfg.entity)}</div></ha-card>`;
        return;
      }

      const a = st.attributes || {};
      const now = Date.now();
      const rows = gtfsBuildDepartures(a, now, {
        maxRows: cfg.max_rows, staleAfterSeconds: cfg.stale_after,
      });
      const fmt = gtfsTimeFormatter(hass);
      const hhmm = (ms) => fmt.format(new Date(ms));
      const origin = cfg.origin_name || gtfsCleanName(a.origin_station_stop_name);
      const dest = cfg.destination_name || gtfsCleanName(a.destination_station_stop_name);
      const title = cfg.title ?? (a.route_route_short_name ? `${a.route_route_short_name}` : "");
      const trips = Array.isArray(a.next_departures_trips) ? a.next_departures_trips : [];
      const onMap = new Set(cfg.show_vehicle_marker
        ? gtfsFindVehicleEntities(hass.states, trips)
          .map((e) => trips[gtfsTripIndex(trips, hass.states[e].attributes.trip_id)])
          .filter((t) => t !== undefined)
          .map(String)
        : []);

      const body = rows.length === 0
        ? `<div class="msg">${gtfsEsc(t.no_departures)}</div>`
        : rows.map((r) => {
          const mins = gtfsMinutesUntil(r.departure, now);
          const countdown = mins <= 0 ? t.now : t.in_min(mins);
          let delay = "";
          if (r.live && r.delaySeconds) {
            const dm = Math.round(r.delaySeconds / 60);
            if (dm !== 0) {
              delay = `<span class="delay ${dm > 0 ? "late" : "early"}">${dm > 0 ? "+" : "−"}${Math.abs(dm)} ${gtfsEsc(t.min)}</span>`;
            }
          }
          const arrival = r.arrival === null ? "–"
            : `${r.arrivalEstimated ? "~" : ""}${gtfsEsc(hhmm(r.arrival))}`;
          const marker = r.tripId && onMap.has(r.tripId)
            ? `<ha-icon class="onmap" icon="mdi:map-marker" title="${gtfsEsc(t.on_map)}"></ha-icon>` : "";
          return `
            <div class="row">
              <div class="line">${gtfsEsc(r.line)}</div>
              <div class="dep">
                <span class="time ${r.live ? "live" : ""}" title="${gtfsEsc(r.live ? t.live : t.scheduled)}">${gtfsEsc(hhmm(r.departure))}</span>
                ${delay}
                <div class="sub">${gtfsEsc(countdown)}</div>
              </div>
              <div class="arr" title="${gtfsEsc(r.arrivalEstimated ? t.estimated : "")}">${arrival}</div>
              <div class="mark">${marker}</div>
            </div>`;
        }).join("");

      const rtUpdated = gtfsParseTime(a.gtfs_rt_updated_at);
      const rtFresh = rtUpdated !== null && now - rtUpdated <= cfg.stale_after * 1000;
      const updated = rtUpdated ?? gtfsParseTime(a.gtfs_updated_at);
      const footer = updated
        ? `${rtFresh ? `<span class="dot"></span>${gtfsEsc(t.live)} · ` : ""}${gtfsEsc(t.updated)} ${gtfsEsc(hhmm(updated))}`
        : "";

      this.shadowRoot.innerHTML = `${GtfsDeparturesCard.styles}
        <ha-card>
          ${title ? `<h1 class="card-header">${gtfsEsc(title)}</h1>` : ""}
          <div class="content">
            <div class="row head">
              <div class="line"></div>
              <div class="dep">${gtfsEsc(t.departs)}<div class="stop">${gtfsEsc(origin)}</div></div>
              <div class="arr">${gtfsEsc(t.arrives)}<div class="stop">${gtfsEsc(dest)}</div></div>
              <div class="mark"></div>
            </div>
            ${body}
            ${footer ? `<div class="footer">${footer}</div>` : ""}
          </div>
        </ha-card>`;
    }

    static get styles() {
      return `<style>
        ha-card { overflow: hidden; }
        .card-header { margin: 0; padding: 12px 16px 0; font-size: 1.2em; font-weight: 500; }
        .content { padding: 8px 16px 12px; }
        .row { display: grid; grid-template-columns: 2.4em 1fr 1fr 1.5em; gap: 8px;
               align-items: center; padding: 8px 0;
               border-bottom: 1px solid var(--divider-color, rgba(127,127,127,.2)); }
        .row:last-of-type { border-bottom: none; }
        .head { font-size: .8em; color: var(--secondary-text-color); padding-top: 0; align-items: end; }
        .stop { font-weight: 500; color: var(--primary-text-color); white-space: nowrap;
                overflow: hidden; text-overflow: ellipsis; }
        .line { background: var(--primary-color); color: var(--text-primary-color, #fff);
                border-radius: 6px; text-align: center; font-weight: 600; padding: 2px 0; }
        .head .line { background: none; }
        .time { font-size: 1.25em; font-weight: 500; font-variant-numeric: tabular-nums; }
        .time.live { color: var(--success-color, #2e7d32); }
        .arr { font-size: 1.1em; font-variant-numeric: tabular-nums; }
        .head .arr, .head .dep { font-size: 1em; }
        .sub { font-size: .8em; color: var(--secondary-text-color); }
        .delay { font-size: .8em; margin-left: 4px; }
        .delay.late { color: var(--error-color, #c62828); }
        .delay.early { color: var(--warning-color, #ef6c00); }
        .onmap { --mdc-icon-size: 18px; color: var(--secondary-text-color); }
        .msg { padding: 16px; color: var(--secondary-text-color); }
        .msg.warn { color: var(--error-color); }
        .footer { margin-top: 6px; font-size: .75em; color: var(--secondary-text-color);
                  display: flex; align-items: center; gap: 6px; }
        .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--success-color, #2e7d32); }
      </style>`;
    }
  }

  class GtfsVehicleMapCard extends HTMLElement {
    setConfig(config) {
      if (!config || !config.entity) throw new Error("entity is required (a gtfs2 route sensor)");
      this._config = {
        aspect_ratio: "16:9",
        fit: "next",
        show_home: true,
        min_zoom: 11,
        max_zoom: 16,
        stale_after: 300,
        ...config,
      };
      if (!["next", "all", "none"].includes(this._config.fit)) {
        throw new Error('fit must be "next", "all" or "none"');
      }
      if (!(this._config.min_zoom <= this._config.max_zoom)) {
        throw new Error("min_zoom must be <= max_zoom");
      }
      if (!this.shadowRoot) this.attachShadow({ mode: "open" });
      this._planKey = null;
      this._mapCard = null;
      this._update();
    }

    set hass(hass) {
      this._hass = hass;
      this._update();
    }

    getCardSize() {
      return 6;
    }

    getGridOptions() {
      return { columns: 12, min_columns: 6, rows: "auto" };
    }

    static getStubConfig(hass) {
      return GtfsDeparturesCard.getStubConfig(hass);
    }

    _vehicleEntities() {
      const hass = this._hass;
      const cfg = this._config;
      if (Array.isArray(cfg.vehicles) && cfg.vehicles.length) {
        return cfg.vehicles.filter((e) => {
          const s = hass.states[e];
          return s && s.state !== "unavailable"
            && s.attributes?.latitude !== null && s.attributes?.longitude !== null
            && Number.isFinite(Number(s.attributes?.latitude))
            && Number.isFinite(Number(s.attributes?.longitude));
        });
      }
      // Only buses that have not left the origin stop yet, like the list.
      const trips = gtfsUpcomingTrips(hass.states[cfg.entity]?.attributes, Date.now(),
        { staleAfterSeconds: cfg.stale_after });
      return gtfsFindVehicleEntities(hass.states, trips);
    }

    _plan(vehicles) {
      const hass = this._hass;
      const cfg = this._config;
      const positions = {};
      for (const e of vehicles) {
        const at = hass.states[e].attributes;
        positions[e] = [Number(at.latitude), Number(at.longitude)];
      }
      const lat = Number(hass.config?.latitude);
      const lon = Number(hass.config?.longitude);
      const width = this.getBoundingClientRect().width || this.clientWidth || 500;
      return gtfsMapPlan({
        vehicles,
        positions,
        nextVehicle: gtfsNextVehicle(hass.states, hass.states[cfg.entity]?.attributes, Date.now(),
          { staleAfterSeconds: cfg.stale_after }),
        home: Number.isFinite(lat) && Number.isFinite(lon) ? [lat, lon] : null,
        homeEntity: cfg.show_home && Boolean(hass.states["zone.home"]),
        extra: Array.isArray(cfg.extra_entities) ? cfg.extra_entities : [],
        fit: cfg.fit,
        minZoom: cfg.min_zoom,
        maxZoom: cfg.max_zoom,
        widthPx: width,
        heightPx: gtfsAspectHeight(width, cfg.aspect_ratio),
      });
    }

    async _update() {
      if (!this.shadowRoot || !this._config || !this._hass) return;
      const t = gtfsT(this._hass);
      const cfg = this._config;

      if (!this._hass.states[cfg.entity]) {
        this._mapCard = null;
        this._planKey = null;
        this.shadowRoot.innerHTML = `<ha-card><div style="padding:16px;color:var(--error-color)">${gtfsEsc(t.entity_missing)}: ${gtfsEsc(cfg.entity)}</div></ha-card>`;
        return;
      }

      const vehicles = this._vehicleEntities();
      if (vehicles.length === 0) {
        if (this._planKey !== "") {
          this._planKey = "";
          this._mapCard = null;
          const title = cfg.title ? `<h1 style="margin:0;padding:12px 16px 0;font-size:1.2em;font-weight:500">${gtfsEsc(cfg.title)}</h1>` : "";
          this.shadowRoot.innerHTML = `<ha-card>${title}<div style="padding:16px;color:var(--secondary-text-color)">${gtfsEsc(t.no_vehicles)}</div></ha-card>`;
        }
        return;
      }

      // The built-in card is rebuilt only when the plan changes (which buses,
      // which ones are in focus, zoom cap), not when positions move: auto_fit
      // follows those.
      const plan = this._plan(vehicles);
      const key = JSON.stringify(plan);
      if (key !== this._planKey) {
        this._planKey = key;
        const helpers = await window.loadCardHelpers();
        if (this._planKey !== key) return; // superseded while awaiting
        const mapConfig = {
          type: "map",
          entities: plan.entities,
          auto_fit: plan.auto_fit,
          fit_zones: plan.fit_zones,
          default_zoom: plan.default_zoom,
          aspect_ratio: cfg.aspect_ratio,
        };
        if (cfg.title) mapConfig.title = cfg.title;
        if (cfg.theme_mode) mapConfig.theme_mode = cfg.theme_mode;
        const card = helpers.createCardElement(mapConfig);
        card.hass = this._hass;
        this._mapCard = card;
        this.shadowRoot.replaceChildren(card);
        if (cfg.debug) console.info("gtfs-vehicle-map-card plan", plan);
        return;
      }

      if (this._mapCard) this._mapCard.hass = this._hass;
    }
  }

  if (!customElements.get("gtfs-departures-card")) {
    customElements.define("gtfs-departures-card", GtfsDeparturesCard);
  }
  if (!customElements.get("gtfs-vehicle-map-card")) {
    customElements.define("gtfs-vehicle-map-card", GtfsVehicleMapCard);
  }

  window.customCards = window.customCards || [];
  for (const c of [
    { type: "gtfs-departures-card", name: "GTFS Departures", description: "Upcoming departures for a gtfs2 route sensor, with live times." },
    { type: "gtfs-vehicle-map-card", name: "GTFS Vehicle Map", description: "Map of the vehicles serving a gtfs2 route's upcoming departures." },
  ]) {
    if (!window.customCards.some((x) => x.type === c.type)) window.customCards.push(c);
  }

  console.info(`%c GTFS-BUS-CARDS %c v${GTFS_BUS_CARDS_VERSION} `,
    "color:#fff;background:#1565c0;font-weight:600", "color:#1565c0;background:#fff");
}
