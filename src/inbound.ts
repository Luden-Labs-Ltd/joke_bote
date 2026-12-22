import { createHmac, randomBytes } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";

type Kind = "source" | "auth" | "distributed" | "surge" | "normal" | "test";
export type TrafficSignal = {
  kind: Kind;
  requests: number;
  sources: number;
  denied: number;
  hits: number;
  source: string;
};
type Entry = { hits: number; denied: number };

// One bounded one-minute window per process. No URLs, request bodies or credentials.
export class TrafficMeter {
  private readonly salt = randomBytes(32);
  private readonly counts = new Map<string, Entry>();
  private readonly sent = new Map<Kind, number>();
  private start?: number;
  private requests = 0;
  private denied = 0;
  private baseline = 0;
  private active = false;
  private noisy = false;
  private quiet = 0;
  constructor(
    private readonly report: (signal: TrafficSignal) => void,
    private readonly floor = 900,
  ) {}
  get size() {
    return this.counts.size;
  }
  private notify(kind: Kind, now: number, source = "-", hits = 0) {
    if (kind !== "normal") {
      this.active = true;
      this.noisy = true;
      if (now - (this.sent.get(kind) ?? -Infinity) < 1800000) return;
    }
    this.sent.set(kind, now);
    this.report({ kind, requests: this.requests, sources: this.size, denied: this.denied, hits, source });
  }
  tick(now = Date.now()) {
    this.start ??= now;
    if (now - this.start < 60000) return;
    if (this.active) {
      this.quiet = this.noisy ? 0 : this.quiet + 1;
      if (this.quiet >= 2) {
        this.notify("normal", now);
        this.active = false;
        this.quiet = 0;
        this.sent.clear();
      }
    }
    if (!this.noisy) this.baseline = this.baseline * 0.8 + this.requests * 0.2;
    this.start = now;
    this.noisy = false;
    this.requests = 0;
    this.denied = 0;
    this.counts.clear();
  }
  observe(ip: string, status = 0, now = Date.now()) {
    this.tick(now);
    this.requests++;
    const denied = status === 401 || status === 403;
    if (denied) this.denied++;
    if (ip.length <= 45 && isIP(ip)) {
      const id = createHmac("sha256", this.salt).update(ip).digest("hex").slice(0, 12);
      let entry = this.counts.get(id);
      if (!entry && this.size < 4096) {
        entry = { hits: 0, denied: 0 };
        this.counts.set(id, entry);
      }
      if (entry) {
        entry.hits++;
        if (denied && ++entry.denied >= 30) this.notify("auth", now, id, entry.denied);
        if (entry.hits >= 300) this.notify("source", now, id, entry.hits);
      }
    }
    if (this.denied >= 100) this.notify("auth", now);
    if (this.requests >= Math.max(this.floor, Math.ceil(5 * this.baseline))) {
      this.notify(this.size >= 50 ? "distributed" : "surge", now);
    }
  }
}

export async function sendSignal(signal: TrafficSignal, env = process.env) {
  const key = env.TRAFFIC_SIGNING_KEY;
  const serviceId = env.RAILWAY_SERVICE_ID;
  const environmentId = env.RAILWAY_ENVIRONMENT_ID;
  if (key && serviceId && environmentId) {
    const { kind, requests, sources, denied, hits, source } = signal;
    const payload = JSON.stringify({
      origin: serviceId + "/" + environmentId,
      time: Date.now(),
      message: `LLTraffic1 ${kind} ${requests} ${sources} ${denied} ${hits} ${source}`,
    });
    const signature = createHmac("sha256", key).update(payload).digest("hex");
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch("https://managerltd-production.up.railway.app/webhooks/traffic", {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(4000),
          headers: { "Content-Type": "application/json", "X-Traffic-Signature": signature },
          body: payload,
        });
        await response.body?.cancel();
        if (response.ok) return true;
        if (response.status < 500) return false;
      } catch {
        // Reuse the signed payload. The receiver deduplicates retries.
      }
    }
    return false;
  }
  const dsn = env.TRAFFIC_SENTRY_DSN || env.SENTRY_DSN;
  if (!dsn) return false;
  const u = new URL(dsn);
  if (
    u.protocol !== "https:" ||
    !/^o\d+\.ingest(\.[a-z]+)?\.sentry\.io$/.test(u.hostname) ||
    !/^\/\d+$/.test(u.pathname) ||
    !/^[a-z0-9]+$/i.test(u.username)
  )
    return false;
  const project = env.RAILWAY_PROJECT_NAME || "unknown";
  const service = env.RAILWAY_SERVICE_NAME || "unknown";
  const environment = env.RAILWAY_ENVIRONMENT_NAME || "unknown";
  const { kind, requests, sources, denied, hits, source } = signal;
  const id = randomBytes(16).toString("hex");
  const event = {
    event_id: id,
    platform: "other",
    timestamp: Date.now() / 1000,
    level: "error",
    environment,
    message: `LLTraffic1 ${kind} ${requests} ${sources} ${denied} ${hits} ${source}`,
    tags: { traffic_project: project, traffic_service: service, traffic_environment: environment },
    fingerprint: ["traffic-v1", project, service, environment, kind, String(Math.floor(Date.now() / 1800000))],
  };
  const body = [{ event_id: id }, { type: "event" }, event].map((row) => JSON.stringify(row)).join("\n") + "\n";
  const result = await fetch(u.origin + "/api" + u.pathname + "/envelope/", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(4000),
    headers: {
      "Content-Type": "application/x-sentry-envelope",
      "X-Sentry-Auth": "Sentry sentry_version=7, sentry_key=" + u.username,
    },
    body,
  });
  await result.body?.cancel();
  return result.ok;
}

if (
  process.env.RAILWAY_SERVICE_ID &&
  (process.env.TRAFFIC_SIGNING_KEY || process.env.TRAFFIC_SENTRY_DSN || process.env.SENTRY_DSN) &&
  process.env.TRAFFIC_ALERTS_DISABLED !== "1"
) {
  const meter = new TrafficMeter(
    (signal) => {
      void sendSignal(signal)
        .catch(() => false)
        .then((ok) => {
          if (!ok) console.warn("Traffic signal delivery failed");
        });
    },
    Math.max(900, Number(process.env.TRAFFIC_RPM_FLOOR) || 900),
  );
  setInterval(() => meter.tick(), 10000).unref();
  channel("http.server.request.start").subscribe((data) => {
    try {
      const { request, response } = data as { request: IncomingMessage; response: ServerResponse };
      const ip = request.headers["x-real-ip"];
      const address = typeof ip === "string" && request.headers["x-railway-edge"] ? ip : "";
      let recorded = false;
      const record = () => {
        if (recorded) return;
        recorded = true;
        try {
          meter.observe(address, response.statusCode);
        } catch {
          /* Telemetry must not affect the response. */
        }
      };
      response.once("finish", record);
      response.once("close", record);
    } catch {
      /* Ignore incompatible HTTP implementations. */
    }
  });
  console.info("Inbound traffic alerts enabled v1");
}
