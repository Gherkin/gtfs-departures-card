/*
 * Tests for the pure helpers in dist/gtfs-departures-card.js.
 * No dependencies. The card file defines no exports, so run it concatenated:
 *
 *   cat dist/gtfs-departures-card.js test/test.js | node
 *
 * (see README "Development" for running it with Docker when node isn't installed)
 */

const assert = require("node:assert/strict");

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`ok   - ${name}`);
  } catch (e) {
    failures += 1;
    console.log(`FAIL - ${name}\n       ${e.message.split("\n").join("\n       ")}`);
  }
}

// Captured from a real gtfs2 sensor (UL line 6, Roslagsgatan -> Mistelgatan södra).
const ATTRS = {
  route_route_short_name: "6",
  origin_station_stop_name: "Uppsala Roslagsgatan",
  destination_station_stop_name: "Uppsala Mistelgatan södra",
  next_departures: [
    "2026-11-29T19:10:38+00:00", "2026-11-29T19:32:38+00:00", "2026-11-29T19:54:52+00:00",
    "2026-11-29T20:16:40+00:00", "2026-11-29T20:37:44+00:00", "2026-11-29T21:13:11+00:00",
  ],
  next_departures_trips: [
    "33010100242766337", "33010100242766370", "33010100242766403",
    "33010100242766436", "33010100242766469", "33010100242766502",
  ],
  next_departures_destination_arrival_times: [
    "2026-11-29T19:18:50+00:00", "2026-11-29T19:40:22+00:00", "2026-11-29T20:02:31+00:00",
    "2026-11-29T20:23:15+00:00", "2026-11-29T20:45:29+00:00", "2026-11-29T21:20:43+00:00",
  ],
  gtfs_rt_updated_at: "2026-11-29T18:59:13.970118+00:00",
  next_departure_realtime: "2026-11-29T19:09:11+00:00",
  next_departures_realtime: ["2026-11-29T19:09:11+00:00"],
  next_delay_realtime: -87,
  next_delays_realtime: [-87],
};
const T = (iso) => Date.parse(iso);
const NOW = T("2026-11-29T19:00:00+00:00");

test("builds rows in departure order, limited to maxRows", () => {
  const rows = gtfsBuildDepartures(ATTRS, NOW, { maxRows: 3 });
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.tripId),
    ["33010100242766337", "33010100242766370", "33010100242766403"]);
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i].departure >= rows[i - 1].departure);
});

test("matches realtime to its scheduled trip via realtime - delay", () => {
  const [first, second] = gtfsBuildDepartures(ATTRS, NOW);
  assert.equal(first.live, true);
  assert.equal(first.departure, T("2026-11-29T19:09:11+00:00"));
  assert.equal(first.delaySeconds, -87);
  assert.equal(second.live, false);
  assert.equal(second.departure, T("2026-11-29T19:32:38+00:00"));
});

test("estimates arrival as scheduled arrival + current delay", () => {
  const [first, second] = gtfsBuildDepartures(ATTRS, NOW);
  assert.equal(first.arrival, T("2026-11-29T19:18:50+00:00") - 87 * 1000);
  assert.equal(first.arrivalEstimated, true);
  assert.equal(second.arrival, T("2026-11-29T19:40:22+00:00"));
  assert.equal(second.arrivalEstimated, false);
});

test("realtime for a later trip is not pinned to the first trip", () => {
  // Trip 2 is 3 min late; trip 1 has no realtime.
  const attrs = { ...ATTRS,
    next_departures_realtime: ["2026-11-29T19:35:38+00:00"], next_delays_realtime: [180] };
  const rows = gtfsBuildDepartures(attrs, NOW);
  assert.equal(rows[0].tripId, "33010100242766337");
  assert.equal(rows[0].live, false);
  assert.equal(rows[1].tripId, "33010100242766370");
  assert.equal(rows[1].live, true);
  assert.equal(rows[1].departure, T("2026-11-29T19:35:38+00:00"));
});

test("re-sorts when a delayed bus departs after the next one", () => {
  // Trip 1 is 25 min late, so trip 2 (19:32:38) leaves first.
  const attrs = { ...ATTRS,
    next_departures_realtime: ["2026-11-29T19:35:38+00:00"], next_delays_realtime: [1500] };
  const rows = gtfsBuildDepartures(attrs, NOW);
  assert.equal(rows[0].tripId, "33010100242766370");
  assert.equal(rows[1].tripId, "33010100242766337");
  assert.equal(rows[1].live, true);
});

test("ignores stale realtime data", () => {
  const later = T("2026-11-29T19:05:00+00:00"); // rt is ~6 min old, default stale_after 300 s
  const [first] = gtfsBuildDepartures(ATTRS, later);
  assert.equal(first.live, false);
  assert.equal(first.departure, T("2026-11-29T19:10:38+00:00"));
});

test("drops departures that have already left (after a grace period)", () => {
  const rows = gtfsBuildDepartures(ATTRS, T("2026-11-29T19:33:30+00:00"));
  assert.equal(rows[0].tripId, "33010100242766403");
});

test("handles missing or malformed attributes", () => {
  assert.deepEqual(gtfsBuildDepartures(undefined, NOW), []);
  assert.deepEqual(gtfsBuildDepartures({}, NOW), []);
  const attrs = { next_departures: ["garbage", "2026-11-29T19:10:38+00:00"],
    next_departures_realtime: ["-"], next_delays_realtime: ["x"] };
  const rows = gtfsBuildDepartures(attrs, NOW);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].arrival, null);
  assert.equal(rows[0].tripId, null);
});

test("finds positioned vehicle entities for the given trips", () => {
  const states = {
    "sensor.buss_6_1": { state: "6 → X", attributes: { trip_id: "33010100242766337", latitude: 59.85, longitude: 17.6 } },
    "sensor.buss_6_2": { state: "unavailable", attributes: { trip_id: "33010100242766370", latitude: 59.8, longitude: 17.6 } },
    "sensor.buss_6_3": { state: "6 → X", attributes: { trip_id: "33010100242766403", latitude: null, longitude: null } },
    "sensor.other_bus": { state: "x", attributes: { trip_id: "999", latitude: 59, longitude: 17 } },
    "person.me": { state: "home", attributes: { latitude: 59, longitude: 17 } },
  };
  assert.deepEqual(gtfsFindVehicleEntities(states, ATTRS.next_departures_trips), ["sensor.buss_6_1"]);
  assert.deepEqual(gtfsFindVehicleEntities(states, undefined), []);
});

test("matches trip_id that Home Assistant turned into a (rounded) number", () => {
  // Real case: a template sensor's trip_id "33010100242766337" arrives as a
  // JS number, which rounds to 33010100242766336.
  const rounded = Number("33010100242766337");
  assert.notEqual(String(rounded), "33010100242766337");
  const states = {
    "sensor.buss_6_1": { state: "6 → X", attributes: { trip_id: rounded, latitude: 59.85, longitude: 17.6 } },
  };
  assert.deepEqual(gtfsFindVehicleEntities(states, ATTRS.next_departures_trips), ["sensor.buss_6_1"]);
  assert.equal(gtfsTripIndex(ATTRS.next_departures_trips, rounded), 0);
  assert.equal(gtfsTripIndex(ATTRS.next_departures_trips, "33010100242766370"), 1);
  assert.equal(gtfsTripIndex(ATTRS.next_departures_trips, "999"), -1);
  assert.equal(gtfsTripIndex(ATTRS.next_departures_trips, null), -1);
});

test("next vehicle is the one serving the soonest departure with a position", () => {
  const states = {
    // bus on the 2nd trip, listed first alphabetically
    "sensor.a_bus": { state: "x", attributes: { trip_id: "33010100242766370", latitude: 59.80, longitude: 17.60 } },
    // bus on the 1st trip, trip_id rounded to a number by HA
    "sensor.b_bus": { state: "x", attributes: { trip_id: Number("33010100242766337"), latitude: 59.85, longitude: 17.60 } },
  };
  assert.equal(gtfsNextVehicle(states, ATTRS, NOW), "sensor.b_bus");
  // first trip has no bus -> the next one that does
  delete states["sensor.b_bus"];
  assert.equal(gtfsNextVehicle(states, ATTRS, NOW), "sensor.a_bus");
  assert.equal(gtfsNextVehicle({}, ATTRS, NOW), null);
  assert.equal(gtfsNextVehicle(states, undefined, NOW), null);
});

test("fit view: closest integer zoom that fits, centered between the points", () => {
  const stop = [59.859825, 17.6468];
  const bus = [59.85073, 17.59783]; // ~2.8 km west
  const v = gtfsFitView([stop, bus], 600, 340, 11, 16);
  // x span 1.360e-4 world widths over 520 px -> log2 = 13.87; y span gives 14.30
  assert.equal(v.zoom, 13);
  assert.ok(Math.abs(v.center[1] - (stop[1] + bus[1]) / 2) < 1e-9);
  assert.ok(Math.abs(v.center[0] - (stop[0] + bus[0]) / 2) < 1e-3);
});

test("fit view: clamps to min/max zoom and handles a single point", () => {
  const stop = [59.859825, 17.6468];
  const bus = [59.85073, 17.59783];
  assert.equal(gtfsFitView([stop, bus], 600, 340, 11, 12).zoom, 12);
  assert.equal(gtfsFitView([stop, bus], 600, 340, 14, 16).zoom, 14);
  assert.equal(gtfsFitView([stop], 600, 340, 11, 16).zoom, 16);
  assert.equal(gtfsFitView([stop, [59.0, 14.0]], 600, 340, 11, 16).zoom, 11); // far away -> min
  assert.equal(gtfsFitView([], 600, 340, 11, 16), null);
  assert.equal(gtfsFitView([[NaN, 1]], 600, 340, 11, 16), null);
});

const STOP = [59.859825, 17.6468];
const BUS = [59.85073, 17.59783];
const PLAN = {
  vehicles: ["sensor.buss_6_1", "sensor.buss_6_2"],
  positions: { "sensor.buss_6_1": BUS, "sensor.buss_6_2": [59.84, 17.62] },
  nextVehicle: "sensor.buss_6_1",
  home: STOP, homeEntity: true, extra: [],
  fit: "next", minZoom: 11, maxZoom: 16, widthPx: 600, heightPx: 340,
};
const focusOf = (plan) => Object.fromEntries(plan.entities.map((e) => [e.entity, e.focus]));

test("map plan: home + next bus in focus, other buses shown but not in focus", () => {
  const plan = gtfsMapPlan(PLAN);
  assert.equal(plan.mode, "home+bus");
  assert.deepEqual(focusOf(plan),
    { "sensor.buss_6_1": true, "sensor.buss_6_2": false, "zone.home": true });
  assert.equal(plan.fit_zones, true);
  assert.equal(plan.auto_fit, true);
  assert.equal(plan.default_zoom, 16); // caps the fit at max_zoom
});

test("map plan: home too far for min_zoom -> bus alone at min_zoom", () => {
  const plan = gtfsMapPlan({ ...PLAN, home: [59.0, 14.0] }); // ~200 km away
  assert.equal(plan.mode, "bus (home too far)");
  assert.equal(focusOf(plan)["zone.home"], false);
  assert.equal(focusOf(plan)["sensor.buss_6_1"], true);
  assert.equal(plan.fit_zones, false);
  assert.equal(plan.default_zoom, 11);
});

test("map plan: fit all, no home, none, and a missing next vehicle", () => {
  const all = gtfsMapPlan({ ...PLAN, fit: "all" });
  assert.deepEqual(focusOf(all), { "sensor.buss_6_1": true, "sensor.buss_6_2": true, "zone.home": true });
  const noHome = gtfsMapPlan({ ...PLAN, homeEntity: false });
  assert.equal(noHome.mode, "bus");
  assert.ok(!noHome.entities.some((e) => e.entity === "zone.home"));
  assert.equal(noHome.default_zoom, 16);
  const none = gtfsMapPlan({ ...PLAN, fit: "none" });
  assert.equal(none.auto_fit, false);
  const fallback = gtfsMapPlan({ ...PLAN, nextVehicle: null });
  assert.equal(focusOf(fallback)["sensor.buss_6_1"], true);
  const extra = gtfsMapPlan({ ...PLAN, extra: ["zone.work"] });
  assert.equal(focusOf(extra)["zone.work"], false);
});

test("aspect ratio to height", () => {
  assert.equal(gtfsAspectHeight(1600, "16:9"), 900);
  assert.equal(gtfsAspectHeight(1000, "50%"), 500);
  assert.equal(gtfsAspectHeight(1000, "2"), 500);
  assert.equal(gtfsAspectHeight(1600, "nonsense"), 900);
});

test("upcoming trips leave out buses that have already departed", () => {
  // 19:20: the first trip (19:09 live, 19:10 timetable) has left.
  const trips = gtfsUpcomingTrips(ATTRS, T("2026-11-29T19:20:00+00:00"), {});
  assert.deepEqual(trips, ATTRS.next_departures_trips.slice(1));
  assert.deepEqual(gtfsUpcomingTrips(ATTRS, NOW, {}), ATTRS.next_departures_trips);
  assert.deepEqual(gtfsUpcomingTrips({}, NOW, {}), []);
});

test("escapes HTML in names from the feed", () => {
  assert.equal(gtfsEsc(`<img src=x onerror="a()">&'`), "&lt;img src=x onerror=&quot;a()&quot;&gt;&amp;&#39;");
});

if (failures) {
  console.log(`\n${failures} test(s) failed`);
  process.exit(1);
}
console.log("\nall tests passed");
