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
