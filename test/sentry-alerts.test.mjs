import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SentryAlerts } from "../dist/sentry-alerts.js";

const issue = (level) => ({
  action: "triggered",
  data: { triggered_rule: "Checkout production", event: { issue_id: "123", project: 42, level, message: "private", user: { email: "private" } } },
});

function signed(payload, resource = "event_alert") {
  const body = Buffer.from(JSON.stringify(payload, null, 2));
  return [{
    "sentry-hook-resource": resource,
    "sentry-hook-signature": createHmac("sha256", "test").update(body).digest("hex"),
  }, body];
}

test("accepts only signed alerts and filters severity and unrelated events", async () => {
  const queue = new SentryAlerts(":memory:", "test", new Set([-1]));
  const [headers, body] = signed(issue("fatal"));
  assert.equal(queue.receive({}, body), 401);
  assert.equal(queue.receive(headers, Buffer.concat([body, Buffer.from(" ")])), 401);
  assert.equal(queue.receive(...signed(issue("warning"))), 204);
  assert.equal(queue.receive(...signed(issue("error"))), 204);
  assert.equal(queue.receive(...signed(issue("error"), "error")), 204);
  assert.equal(queue.receive(...signed({ action: "resolved" }, "metric_alert")), 204);
  assert.equal(queue.receive(...signed({ action: "critical", data: { metric_alert: {
    id: "4", identifier: "1", projects: ["shop"], alert_rule: { name: "Log spike" },
  } } }, "metric_alert")), 202);
  const sent = [];
  await queue.flush(async (_, text) => sent.push(text));
  assert.deepEqual(sent, ["🚨 Sentry · CRITICAL\nLog spike\nshop\nПревышен критический порог. В сводке нет конкретной причины.\nhttps://ludenlabs.sentry.io/alerts/1/"]);
  queue.close();
});

test("deduplicates concurrent deliveries, permits escalation and expires cooldown", async () => {
  const queue = new SentryAlerts(":memory:", "test", new Set([-1]));
  const sent = [];
  const send = async (_, text) => sent.push(text);
  queue.receive(...signed(issue("error")), 0);
  await Promise.all([queue.flush(send, 0), queue.flush(send, 0)]);
  queue.receive(...signed(issue("error")), 1);
  queue.receive(...signed(issue("fatal")), 1);
  await queue.flush(send, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0], "🚨 Sentry · FATAL\nCheckout production\nТип сбоя не распознан. Подробности в Sentry.\nПроект #42\nhttps://ludenlabs.sentry.io/issues/123/");
  queue.receive(...signed(issue("error")), 1800000);
  await queue.flush(send, 1800000);
  assert.equal(sent.length, 1);
  queue.close();
});

test("retries only failed active destinations after restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sentry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "state", "alerts.sqlite");
  const first = new SentryAlerts(file, "test", new Set([-1, -2, -3]));
  first.receive(...signed(issue("fatal")), 0);
  await first.flush(async chat => { if (chat !== -1) throw Error(); }, 0);
  first.close();
  const second = new SentryAlerts(file, "test", new Set([-1, -2]));
  const sent = [];
  await second.flush(async chat => sent.push(chat), 1000);
  assert.deepEqual(sent, []);
  await second.flush(async chat => sent.push(chat), 30000);
  assert.deepEqual(sent, [-2]);
  second.close();
});

test("explains a symptom without copying credentials, personal data or log filters", async () => {
  const queue = new SentryAlerts(":memory:", "test", new Set([-1]));
  const payload = issue("fatal");
  payload.data.event.exception = { values: [{ type: "AxiosError", value: "Request failed with status code 503 token=private" }] };
  queue.receive(...signed(payload), 0);
  queue.receive(...signed({ action: "critical", data: {
    description_text: "14 events in the last 5 minutes\nFilter: private",
    metric_alert: { id: "11", identifier: "10", alert_rule: { query: "level:error user:private" } },
  } }, "metric_alert"), 0);
  const sent = [];
  await queue.flush(async (_, text) => sent.push(text), 0);
  assert.match(sent.join(" "), /Сервис временно недоступен \(HTTP 503\)/);
  assert.match(sent.join(" "), /За 5 мин. зарегистрировано событий: 14/);
  assert.doesNotMatch(sent.join(" "), /private|token/);
  queue.close();
});
