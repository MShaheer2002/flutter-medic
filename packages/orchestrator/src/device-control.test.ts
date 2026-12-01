import assert from "node:assert/strict";
import { test } from "node:test";

import {
  assertPoint, bringToForeground, distanceMeters, parseLauncherActivity, playRoute, routePositions, sendToBackground,
  setLocation, setLocked, setNetwork, validateRoute, type Device, type Exec,
} from "./device-control.js";

const android: Device = { platform: "android", deviceId: "emulator-5554", isSimulator: true, applicationId: "com.x.app" };
const phone: Device = { ...android, deviceId: "R58M123ABC", isSimulator: false };
const ios: Device = { platform: "ios", deviceId: "SIM-UDID", isSimulator: true, applicationId: "com.x.app" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function recorder(reply: (command: string, args: string[]) => string = () => "OK") {
  const calls: string[] = [];
  const exec: Exec = async (command, args) => {
    calls.push([command, ...args].join(" "));
    return reply(command, args);
  };
  return { calls, exec };
}

test("android location: longitude first, KO is a failure, a phone is refused", async () => {
  const ok = recorder();
  await setLocation(android, { lat: 31.5204, lng: 74.3587 }, ok.exec);
  assert.deepEqual(ok.calls, ["adb -s emulator-5554 emu geo fix 74.3587 31.5204"]);
  await assert.rejects(setLocation(android, { lat: 1, lng: 1 }, recorder(() => "KO: bad").exec), /refused/);
  await assert.rejects(setLocation(phone, { lat: 1, lng: 1 }, ok.exec), /emulator only/);
  const sim = recorder();
  await setLocation(ios, { lat: 31.5, lng: 74.3 }, sim.exec);
  assert.deepEqual(sim.calls, ["xcrun simctl location SIM-UDID set 31.5,74.3"]);
});

test("coordinates and routes are validated", () => {
  assert.throws(() => assertPoint({ lat: 91, lng: 0 }), /Invalid location/);
  assert.throws(() => assertPoint({ lat: 0, lng: 181 }), /Invalid location/);
  const p = { lat: 0, lng: 0 };
  assert.throws(() => validateRoute([p], 5), /2 to 1000/);
  assert.throws(() => validateRoute(Array(1001).fill(p), 5), /2 to 1000/);
  assert.throws(() => validateRoute([p, p], 0), /speedMps/);
  validateRoute([p, p], 5);
});

test("a route is walked at the given speed and ends on the last point", () => {
  const a = { lat: 0, lng: 0 };
  const b = { lat: 0, lng: 0.01 }; // ~1112 m
  const length = distanceMeters(a, b);
  assert.ok(Math.abs(length - 1112) < 5, String(length));
  const steps = routePositions([a, b], 100);
  assert.equal(steps.length, Math.ceil(length / 100));
  assert.deepEqual(steps.at(-1), b);
  assert.ok(Math.abs(distanceMeters(a, steps[0]) - 100) < 1);
  // a corner: the second leg starts where the first ends
  const corner = routePositions([a, { lat: 0, lng: 0.005 }, { lat: 0.005, lng: 0.005 }], 250);
  assert.ok(corner.some((p) => p.lng === 0.005 && p.lat > 0));
});

test("an android route moves in the background and can be cancelled", async () => {
  const { calls, exec } = recorder();
  const route = await playRoute(android, [{ lat: 0, lng: 0 }, { lat: 0, lng: 0.001 }], 20000, exec, 5);
  assert.equal(calls.length, 1, "returns right after the first position");
  await sleep(60);
  assert.ok(calls.length > 2 && route.done, calls.length + " calls");
  assert.match(calls.at(-1)!, /geo fix 0.001 0$/);

  const second = await playRoute(android, [{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }], 1, exec, 5);
  second.cancel();
  const seen = calls.length;
  await sleep(30);
  assert.equal(calls.length, seen, "no more ticks after cancel");
  assert.ok(second.done);
});

test("a failing tick is kept for the next observe", async () => {
  let n = 0;
  const { exec } = recorder(() => (++n > 2 ? "KO: gone" : "OK"));
  const route = await playRoute(android, [{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }], 100000, exec, 5);
  await sleep(60);
  assert.match(route.error!, /refused/);
  assert.ok(route.done);
});

test("an ios route is one simctl scenario, stopped by clearing", async () => {
  const { calls, exec } = recorder();
  const route = await playRoute(ios, [{ lat: 1, lng: 2 }, { lat: 3, lng: 4 }], 14, exec);
  assert.deepEqual(calls, ["xcrun simctl location SIM-UDID start --speed=14 1,2 3,4"]);
  route.cancel();
  await sleep(5);
  assert.equal(calls.at(-1), "xcrun simctl location SIM-UDID clear");
});

test("network: originals are saved once, only what was on comes back, wireless adb is refused", async () => {
  const reply = (_c: string, args: string[]) => (args.includes("wifi_on") ? "1" : args.includes("mobile_data") ? "0" : "");
  const first = recorder(reply);
  const saved = await setNetwork(android, false, undefined, first.exec);
  assert.deepEqual(saved, { wifi: "1", data: "0" });
  assert.deepEqual(first.calls.slice(2), ["adb -s emulator-5554 shell svc wifi disable", "adb -s emulator-5554 shell svc data disable"]);

  const back = recorder();
  await setNetwork(android, true, saved, back.exec);
  assert.deepEqual(back.calls, ["adb -s emulator-5554 shell svc wifi enable"], "mobile data was off before, and stays off");

  await assert.rejects(setNetwork({ ...phone, deviceId: "192.168.1.5:5555" }, false, undefined, first.exec), /wireless adb/);
  await assert.rejects(setNetwork(ios, false, undefined, first.exec), /shares the Mac/);
});

test("background and foreground", async () => {
  const a = recorder();
  await sendToBackground(android, a.exec);
  assert.deepEqual(a.calls, ["adb -s emulator-5554 shell input keyevent KEYCODE_HOME"]);

  assert.equal(parseLauncherActivity("priority=0 preferredOrder=0\ncom.x.app/.MainActivity\n"), "com.x.app/.MainActivity");
  assert.equal(parseLauncherActivity("No activity found"), undefined);
  const f = recorder((_c, args) => (args.includes("resolve-activity") ? "priority=0\ncom.x.app/com.x.app.MainActivity" : ""));
  await bringToForeground(android, f.exec);
  assert.match(f.calls[1], /am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n com.x.app\/com.x.app.MainActivity$/);
  await assert.rejects(bringToForeground(android, recorder(() => "No activity found").exec), /launcher activity/);

  const i = recorder();
  await bringToForeground(ios, i.exec);
  assert.deepEqual(i.calls, ["xcrun simctl launch SIM-UDID com.x.app"]);
});

test("lock and unlock; a PIN is reported, not worked around", async () => {
  const l = recorder();
  await setLocked(android, true, l.exec);
  assert.deepEqual(l.calls, ["adb -s emulator-5554 shell input keyevent KEYCODE_SLEEP"]);
  await setLocked(android, false, recorder(() => "isKeyguardShowing=false").exec);
  await assert.rejects(setLocked(android, false, recorder(() => "isKeyguardShowing=true").exec), /PIN or pattern/);
  const missing: Exec = async () => Promise.reject(Object.assign(new Error("spawn idb ENOENT"), { code: "ENOENT" }));
  await assert.rejects(setLocked(ios, true, missing), /needs idb/);
});
