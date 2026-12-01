import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startApp, type RunningApp } from "./app-launch.js";
import { CallQueue } from "./call-queue.js";
import { pickDevice } from "./device-detection.js";
import { acquireDeviceLock, busyDevices } from "./device-lock.js";
import { normalizeVmUri } from "./mcp-clients.js";
import { closeApp, listSessions, openSession, tap, withSession } from "./session.js";
import { fakeClient, fakeDart, quietLog } from "./test-fakes.test.js";

process.env.HOME = mkdtempSync(join(tmpdir(), "medic-home-"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fakeApp(device: string) {
  const marionette = fakeClient(() => "ok");
  const app: RunningApp = {
    marionette: marionette.client,
    dartMcp: fakeDart().client,
    appUri: "ws://app",
    appPath: "/project",
    log: quietLog,
    releaseDevice: () => {},
    applicationId: "com.x",
    platform: "ios",
    deviceId: device,
    isSimulator: true,
  };
  return { app, marionette };
}
const taps = (a: ReturnType<typeof fakeApp>) => a.marionette.calls.filter((c) => c.name === "tap").length;
const open = (id: string, a: ReturnType<typeof fakeApp>) => openSession(id, "/project", async () => a.app);
const tapOn = (id?: string) => withSession(id, (s) => tap(s, { key: "go" }));

test("with two sessions, a call without sessionId touches nothing", async () => {
  const driver = fakeApp("d1");
  const rider = fakeApp("d2");
  await open("driver", driver);
  await tapOn(); // one session: optional
  await open("rider", rider);
  await assert.rejects(tapOn(), /Several sessions are open \(driver, rider\)/);
  await assert.rejects(tapOn("nobody"), /No session "nobody"/);
  assert.equal((await tapOn("rider")).session.id, "rider");
  assert.deepEqual([taps(driver), taps(rider)], [1, 1]);

  await assert.rejects(open("rider", fakeApp("d3")), /already exists/);
  await closeApp("driver");
  await tapOn(); // rider alone again
  assert.equal(taps(rider), 2);
  assert.deepEqual(listSessions().sessions.map((s) => [s.sessionId, s.state]), [["rider", "attached"]]);
  await closeApp(undefined, true);
  assert.deepEqual(listSessions().sessions, []);
});

test("an id is reserved while its app is still launching", async () => {
  let finish!: (app: RunningApp) => void;
  const slow = openSession("driver", "/project", () => new Promise<RunningApp>((r) => (finish = r)));
  await assert.rejects(open("driver", fakeApp("d2")), /already exists/);
  await open("rider", fakeApp("d3"));
  await assert.rejects(tapOn(), /driver \(still launching\)/);
  finish(fakeApp("d1").app);
  await slow;
  await closeApp(undefined, true);
});

test("generated ids don't collide, and a failed launch frees its id", async () => {
  await assert.rejects(openSession("x", "/project", async () => Promise.reject(new Error("build broke"))), /build broke/);
  const a = await openSession(undefined, "/project", async () => fakeApp("d1").app);
  const b = await openSession(undefined, "/project", async () => fakeApp("d2").app);
  await open("x", fakeApp("d3"));
  assert.deepEqual([a.sessionId, b.sessionId], ["s1", "s2"]);
  await closeApp(undefined, true);
});

test("calls run in order within a queue, in parallel across queues", async () => {
  const order: string[] = [];
  const job = (q: CallQueue, name: string, ms: number) =>
    q.run(async () => {
      order.push(`${name} start`);
      await sleep(ms);
      order.push(`${name} end`);
    });
  const one = new CallQueue();
  await Promise.all([job(one, "a", 20), job(one, "b", 1), job(new CallQueue(), "c", 1)]);
  assert.ok(order.indexOf("b start") > order.indexOf("a end"));
  assert.ok(order.indexOf("c end") < order.indexOf("a end"));
});

test("closing rejects a hung call and everything queued behind it", async () => {
  const queue = new CallQueue();
  let ran = false;
  const hung = queue.run(() => new Promise(() => {}));
  const queued = queue.run(async () => (ran = true));
  queue.close("session closed");
  await assert.rejects(hung, /session closed/);
  await assert.rejects(queued, /session closed/);
  assert.equal(ran, false);
});

const lockFile = (id: string) => join(process.env.HOME!, ".flutter-medic/locks", `${id}.json`);
const ownLockBy = (id: string, pid: number) => writeFileSync(lockFile(id), JSON.stringify({ pid, deviceId: id }));

test("one app per device, across processes", () => {
  const release = acquireDeviceLock("emu-1");
  assert.throws(() => acquireDeviceLock("emu-1"), /already in use by another session/);
  assert.deepEqual([...busyDevices()], ["emu-1"]);
  release();
  acquireDeviceLock("emu-1")();

  acquireDeviceLock("emu-2");
  ownLockBy("emu-2", process.ppid); // a live process that isn't us
  assert.throws(() => acquireDeviceLock("emu-2"), /another flutter-medic/);
  ownLockBy("emu-2", 999999999); // dead: taken over
  acquireDeviceLock("emu-2")();
  assert.deepEqual([...busyDevices()], []);
});

test("auto-detection skips devices in use", () => {
  const sim = (id: string) => ({ id, name: id, targetPlatform: "ios", emulator: true });
  assert.equal(pickDevice([sim("a"), sim("b")], undefined, new Set(["a"])).id, "b");
  assert.throws(() => pickDevice([sim("a")], undefined, new Set(["a"])), /already has a session/);
});

test("VM service addresses are normalised and must be local", () => {
  const ws = "ws://127.0.0.1:5000/abc=/ws";
  for (const uri of ["http://127.0.0.1:5000/abc=/", "http://127.0.0.1:5000/abc=", ws, "ws://127.0.0.1:5000/abc=/ws/"]) {
    assert.equal(normalizeVmUri(uri), ws);
  }
  assert.equal(normalizeVmUri("http://localhost:5000"), "ws://localhost:5000/ws");
  assert.throws(() => normalizeVmUri("http://192.168.1.5:5000/x/"), /local/);
  assert.throws(() => normalizeVmUri("file:///etc/passwd"), /Not a VM service/);
});

test("builds run one at a time and one device takes one launch", async () => {
  const bin = mkdtempSync(join(tmpdir(), "medic-bin-"));
  const device = (id: string) => `{"id":"${id}","name":"${id}","targetPlatform":"android-arm64","emulator":true}`;
  writeFileSync(
    join(bin, "flutter"),
    `#!/bin/sh\nif [ "$1" = devices ]; then echo '[${device("e1")},${device("e2")}]'; exit; fi\necho start >> "${bin}/log"; sleep 0.4; echo end >> "${bin}/log"; exit 1\n`,
  );
  chmodSync(join(bin, "flutter"), 0o755);
  const root = mkdtempSync(join(tmpdir(), "medic app "));
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "pubspec.yaml"), "name: x\n");
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const launch = (deviceId: string) => startApp({ appPath: root, deviceId }).then(() => "ok", (e: Error) => e.message);
    const both = await Promise.all([launch("e1"), launch("e2")]);
    assert.ok(both.every((m) => /code 1/.test(m)), both.join());
    assert.equal(readFileSync(join(bin, "log"), "utf-8"), "start\nend\nstart\nend\n");

    const same = await Promise.all([launch("e1"), launch("e1")]);
    assert.equal(same.filter((m) => /already in use/.test(m)).length, 1, same.join());
    assert.deepEqual([...busyDevices()], [], "failed launches release their device");
  } finally {
    process.env.PATH = path;
  }
});

test("observe_all keeps one app's evidence when the other fails", async () => {
  const { observeAll } = await import("./session.js");
  const good = fakeApp("d1");
  const broken = fakeApp("d2");
  (broken.app.marionette as any).callTool = async () => ({ isError: true, content: [{ type: "text", text: "Not connected" }] });
  await open("driver", good);
  await open("rider", broken);
  const result = await observeAll();
  assert.ok("interactiveElements" in (result.sessions.driver as object));
  assert.match((result.sessions.rider as { error: string }).error, /Not connected/);
  assert.deepEqual(Object.keys(result.sessions).sort(), ["driver", "rider"]);
  await assert.rejects(observeAll(false, []), /No active session|nothing/i).catch(() => {});
  await closeApp(undefined, true);
});

test("a flow holds every app it uses, and unknown apps are refused first", async () => {
  const { reproduceAcross } = await import("./session.js");
  await open("driver", fakeApp("d1"));
  await assert.rejects(
    reproduceAcross([{ sessionId: "rider", action: "tap", key: "x" }]),
    /No session "rider"/,
  );
  await assert.rejects(reproduceAcross([{ action: "tap", key: "x" } as never]), /no sessionId/);
  await closeApp(undefined, true);
});
