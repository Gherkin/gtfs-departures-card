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

const GTFS_BUS_CARDS_VERSION = "0.1.1";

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
      this._config = { aspect_ratio: "16:9", default_zoom: 14, ...config };
      if (!this.shadowRoot) this.attachShadow({ mode: "open" });
      this._entityKey = null;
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
            && Number.isFinite(Number(s.attributes?.latitude))
            && s.attributes?.latitude !== null;
        });
      }
      const trips = hass.states[cfg.entity]?.attributes?.next_departures_trips;
      return gtfsFindVehicleEntities(hass.states, trips);
    }

    async _update() {
      if (!this.shadowRoot || !this._config || !this._hass) return;
      const t = gtfsT(this._hass);
      const cfg = this._config;

      if (!this._hass.states[cfg.entity]) {
        this._mapCard = null;
        this._entityKey = null;
        this.shadowRoot.innerHTML = `<ha-card><div style="padding:16px;color:var(--error-color)">${gtfsEsc(t.entity_missing)}: ${gtfsEsc(cfg.entity)}</div></ha-card>`;
        return;
      }

      const vehicles = this._vehicleEntities();
      const extra = Array.isArray(cfg.extra_entities) ? cfg.extra_entities : [];
      const entities = [...vehicles, ...extra];
      const key = entities.join("|");

      if (entities.length === 0) {
        if (this._entityKey !== "") {
          this._entityKey = "";
          this._mapCard = null;
          const title = cfg.title ? `<h1 style="margin:0;padding:12px 16px 0;font-size:1.2em;font-weight:500">${gtfsEsc(cfg.title)}</h1>` : "";
          this.shadowRoot.innerHTML = `<ha-card>${title}<div style="padding:16px;color:var(--secondary-text-color)">${gtfsEsc(t.no_vehicles)}</div></ha-card>`;
        }
        return;
      }

      if (key !== this._entityKey) {
        this._entityKey = key;
        const helpers = await window.loadCardHelpers();
        if (this._entityKey !== key) return; // superseded while awaiting
        const mapConfig = {
          type: "map",
          entities,
          auto_fit: true,
          aspect_ratio: cfg.aspect_ratio,
          default_zoom: cfg.default_zoom,
        };
        if (cfg.title) mapConfig.title = cfg.title;
        if (cfg.theme_mode) mapConfig.theme_mode = cfg.theme_mode;
        const card = helpers.createCardElement(mapConfig);
        card.hass = this._hass;
        this._mapCard = card;
        this.shadowRoot.replaceChildren(card);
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
