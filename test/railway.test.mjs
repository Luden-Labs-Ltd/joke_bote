import test from "node:test";
import assert from "node:assert/strict";
import { RailwayAlerts, stage } from "../dist/railway.js";
const resource = {
  workspace: { id: "ws" },
  project: { id: "p", name: "shop" },
  environment: { id: "e", name: "dev" },
  service: { id: "s", name: "api" },
  deployment: { id: "d" },
};
const now = Date.now();
const body = (type, delta = 0) =>
  Buffer.from(
    JSON.stringify({
      type: "Deployment." + type,
      timestamp: new Date(now + delta).toISOString(),
      resource,
      details: { commitMessage: "private" },
    }),
  );
test("Railway isolates environments, rejects untrusted events and handles ordering", async () => {
  const q = new RailwayAlerts(":memory:", "abc", "ws", new Set([-1]));
  const event = (type, d) => q.receiveRailway("abc", body(type, d), now);
  assert.equal(q.receiveRailway("bad", body("failed"), now), 401);
  assert.equal(event("deployed", -1000), 204);
  assert.equal(event("crashed", -3000), 204);
  assert.equal(event("oom_killed", 10), 202);
  assert.equal(event("oom_killed", 10), 204);
  assert.equal(event("deployed", 70000), 202);
  let messages = [];
  await q.flush(async (_, m) => messages.push(m), now);
  assert.equal(messages.length, 2);
  assert.match(messages[0], /ТЕСТОВЫЙ СТЕНД.*dev/i);
  assert.match(messages[0], /памяти/);
  assert.doesNotMatch(messages.join(""), /private/);
  assert.match(messages[1], /восстановлен/i);
  q.close();
});
test("QA project even in production and staging are test stands", () => {
  for (const a of [
    ["bgu-qa", "production", "app"],
    ["shop", "staging", "api"],
    ["web", "production", "test-admin"],
    ["X", "QA", "x"],
  ])
    assert.match(stage(...a), /ТЕСТОВЫЙ/);
  assert.doesNotMatch(stage("DevOps", "production", "api"), /ТЕСТОВЫЙ/);
});
test("volume and monitor recoveries are independent of releases", async () => {
  const q = new RailwayAlerts(":memory:", "abc", "ws", new Set([-1]));
  const event = (type, d) =>
    q.receiveRailway(
      "abc",
      Buffer.from(JSON.stringify({ type, resource, timestamp: new Date(now + d).toISOString() })),
      now,
    );
  assert.equal(event("VolumeAlert.triggered", 1), 202);
  assert.equal(event("Deployment.deployed", 2), 204);
  assert.equal(event("Monitor.triggered", 3), 202);
  assert.equal(event("VolumeAlert.resolved", 4), 202);
  assert.equal(event("Monitor.resolved", 5), 202);
  assert.equal(event("Deployment.building", 6), 204);
  assert.equal(q.receiveRailway("abc", Buffer.from("{"), now), 400);
  assert.equal(q.receiveRailway("abc", Buffer.from(body("failed").toString().replace('"ws"', '"other"')), now), 403);
  const sent = [];
  await q.flush(async (_, m) => sent.push(m), now);
  assert.equal(sent.length, 4);
  assert.match(sent[0], /диск/);
  assert.match(sent[3], /норм/);
  q.close();
});

test("unavailable service metadata still permits volume alerts with no service link", async () => {
  const q = new RailwayAlerts(":memory:", "abc", "ws", new Set([-1]));
  const payload = {
    type: "VolumeAlert.triggered",
    timestamp: new Date(now).toISOString(),
    resource: { ...resource, service: undefined, volume: { id: "disk", name: "database" } },
  };
  assert.equal(q.receiveRailway("abc", Buffer.from(JSON.stringify(payload)), now), 202);
  const sent = [];
  await q.flush(async (_, m) => sent.push(m), now);
  assert.match(sent[0], /database/);
  assert.doesNotMatch(sent[0], /\/service\//);
  q.close();
});

test("simultaneous CPU and RAM alerts include only the known metric and threshold", async () => {
  const q = new RailwayAlerts(":memory:", "abc", "ws", new Set([-1]));
  const send = (measurement, threshold, type = "triggered", delta = 0) =>
    q.receiveRailway(
      "abc",
      Buffer.from(
        JSON.stringify({
          type: "Monitor." + type,
          timestamp: new Date(now + delta).toISOString(),
          resource,
          details: { measurement, threshold, value: "private", payload: "private" },
        }),
      ),
      now,
    );
  assert.equal(send("CPU_USAGE", 0.85), 202);
  assert.equal(send("MEMORY_USAGE_GB", 1.8), 202);
  assert.equal(send("CPU_USAGE", 0.85, "resolved", 1000), 202);
  const sent = [];
  await q.flush(async (_, m) => sent.push(m), now);
  assert.equal(sent.length, 3);
  assert.match(sent[0], /CPU.*0[,.]85 vCPU/);
  assert.match(sent[1], /память.*1[,.]8 ГБ/i);
  assert.match(sent[2], /CPU.*норм/);
  assert.doesNotMatch(sent.join(""), /private/);
  q.close();
});

test("disk monitors can identify a volume without a service", async () => {
  const q = new RailwayAlerts(":memory:", "abc", "ws", new Set([-1]));
  const data = {
    type: "Monitor.triggered",
    timestamp: new Date(now).toISOString(),
    resource: { ...resource, service: undefined, volume: { id: "v", name: "db-volume" } },
    details: { measurement: "DISK_USAGE_GB", threshold: 42.5 },
  };
  assert.equal(q.receiveRailway("abc", Buffer.from(JSON.stringify(data)), now), 202);
  let sent = [];
  await q.flush(async (_, s) => sent.push(s), now);
  assert.match(sent[0], /диск.*42[,.]5 ГБ/i);
  q.close();
});

test("Railway sample crash without a service is acknowledged without claiming a real outage", async () => {
  const q = new RailwayAlerts(":memory:", "abc", "ws", new Set([-1]));
  const data = {
    type: "Deployment.crashed",
    resource: { ...resource, service: undefined },
    timestamp: new Date(now).toISOString(),
  };
  const input = Buffer.from(JSON.stringify(data));
  assert.equal(q.receiveRailway("abc", input, now), 204);
  assert.equal(q.receiveRailway("wrong", input, now), 401);
  const sent = [];
  await q.flush(async (_, text) => sent.push(text), now);
  assert.deepEqual(sent, []);
  q.close();
});

test("monitor events with only an environment link to its dashboard", async () => {
  const q = new RailwayAlerts(":memory:", "abc", "ws", new Set([-1]));
  const payload = {
    type: "Monitor.triggered",
    resource: { ...resource, service: undefined, monitor: { id: "m1", name: "SENTRY · Network egress · backend" } },
    timestamp: new Date(now).toISOString(),
  };
  assert.equal(q.receiveRailway("abc", Buffer.from(JSON.stringify(payload)), now), 202);
  const sent = [];
  await q.flush(async (_, text) => sent.push(text), now);
  assert.match(sent[0], /Исходящий трафик/);
  assert.match(sent[0], /project\/p\/observability\?environmentId=e/);
  q.close();
});
