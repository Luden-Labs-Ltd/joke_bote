import { timingSafeEqual } from "node:crypto";
import { AlertQueue } from "./alert-queue.js";

export function stage(project: string, environment: string, service: string): string {
  const test = /(?:^|[^a-z0-9])(?:dev|development|qa|staging|stage|test|testing|sandbox|preview)\d*(?:$|[^a-z0-9])/i;
  return [project, environment, service].some((name) => test.test(name))
    ? `🧪 ТЕСТОВЫЙ СТЕНД · ${environment}`
    : environment;
}

const failures = new Map([
  ["VolumeAlert.triggered", "Railway предупреждает о заполнении диска. Проверьте свободное место на Volume."],
  ["Monitor.triggered", "Сработал порог нагрузки Railway. Проверьте метрики сервиса."],
  ["Deployment.crashed", "Процесс завершился с ошибкой."],
  ["Deployment.oom_killed", "Railway остановил процесс из-за нехватки памяти."],
  ["Deployment.failed", "Не удалось развернуть новую версию. Предыдущая версия может продолжать работать."],
]);
const successes = new Set([
  "VolumeAlert.resolved",
  "Monitor.resolved",
  "Deployment.deployed",
  "Deployment.resumed",
  "Deployment.success",
]);

const metrics = [
  { key: "CPU_USAGE", panel: "CPU", name: "CPU", unit: "vCPU" },
  { key: "MEMORY_USAGE_GB", panel: "RAM", name: "Оперативная память", unit: "ГБ" },
  { key: "NETWORK_TX_GB", panel: "Network egress", name: "Исходящий трафик", unit: "ГБ" },
  { key: "DISK_USAGE_GB", panel: "Disk", name: "Диск", unit: "ГБ" },
];

function readMetric(
  details: Record<string, unknown> | undefined,
  monitor: { measurement?: unknown; name?: unknown } | undefined,
) {
  const measurement = details?.measurement ?? details?.metric ?? monitor?.measurement;
  const label = typeof monitor?.name === "string" ? monitor.name.split(" · ") : [];
  const match = metrics.find(({ key, panel }) => key === measurement || (label[0] === "SENTRY" && label[1] === panel));
  if (!match) return;
  const { key, name, unit } = match;
  const value = details?.threshold;
  const threshold =
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? ` ${value.toLocaleString("ru-RU", { maximumFractionDigits: 5 })} ${unit}`
      : "";
  return { key, name, threshold };
}

type State = { time: number; since: number | null; reason: string };

export class RailwayAlerts extends AlertQueue {
  constructor(
    file: string,
    private readonly key: string,
    private readonly workspace: string,
    chats: Set<number>,
  ) {
    super(file, chats);
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS railway_state (id TEXT PRIMARY KEY, time INTEGER, since INTEGER, reason TEXT)",
    );
  }

  // Resolve only registered service/environment IDs seen in trusted Railway events.
  trafficUrl(origin: string): string | undefined {
    const pair = /^([\w-]+)\/([\w-]+)$/.exec(origin);
    if (!pair) return;
    const [, service, environment] = pair;
    const row = this.db.prepare(`SELECT json_extract(id,'$[0]') AS project FROM railway_state
      WHERE json_valid(id) AND json_extract(id,'$[1]')=? AND json_extract(id,'$[2]')=?
      ORDER BY time DESC LIMIT 1`).get(environment, service) as {project: string} | undefined;
    if (row && /^[\w-]+$/.test(row.project))
      return `https://railway.com/project/${row.project}/observability?environmentId=${environment}`;
  }

  receiveRailway(header: string | string[] | undefined, body: Buffer, now = Date.now()): number {
    if (
      !this.key ||
      typeof header !== "string" ||
      Buffer.byteLength(header) !== Buffer.byteLength(this.key) ||
      !timingSafeEqual(Buffer.from(header), Buffer.from(this.key))
    )
      return 401;
    let event;
    try {
      event = JSON.parse(body.toString("utf8"));
    } catch {
      return 400;
    }
    const { type, resource, timestamp } = event ?? {};
    if (!failures.has(type) && !successes.has(type)) return 204;
    if (resource?.workspace?.id !== this.workspace) return 403;
    const { project, environment } = resource;
    const metric = type.startsWith("Monitor.") ? readMetric(event.details, resource.monitor) : undefined;
    const volumeOnly =
      !resource.service && resource.volume && (type.startsWith("VolumeAlert.") || type.startsWith("Monitor."));
    // A monitor may belong to a dashboard rather than a single service.
    const service = volumeOnly
      ? resource.volume
      : (resource.service ??
        (type.startsWith("Monitor.") ? { id: "dashboard", name: "Метрики окружения" } : undefined));
    const time = Date.parse(timestamp);
    if (!Number.isFinite(time) || time > now + 300_000 || time < now - 86_400_000) {
      console.warn("Railway event rejected", {
        type,
        reason: !Number.isFinite(time) ? "invalid time" : "outside time window",
      });
      return 400;
    }
    for (const item of [project, environment, service]) {
      if (
        typeof item?.id !== "string" ||
        !/^[\w-]{1,80}$/.test(item.id) ||
        typeof item.name !== "string" ||
        !item.name.trim()
      ) {
        const field = item === project ? "project" : item === environment ? "environment" : "service or volume";
        // Railway's Test Webhook sends a sample crash with no affected service.
        if (type === "Deployment.crashed" && field === "service or volume" && !item?.id && !item?.name) {
          console.info("Railway crash without a service ignored");
          return 204;
        }
        console.warn("Railway event rejected", { type, field, hasId: Boolean(item?.id), hasName: Boolean(item?.name) });
        return 400;
      }
    }
    const source = type.split(".")[0];
    const component =
      source === "Monitor"
        ? (resource.monitor?.id ?? event.details?.monitorId ?? metric?.key)
        : source === "VolumeAlert"
          ? (resource.volume?.id ?? event.details?.volumeId)
          : "";
    const id = JSON.stringify([project.id, environment.id, service.id, source, component ?? ""]);
    return this.db.transaction(() => {
      const old = this.db.prepare("SELECT * FROM railway_state WHERE id=?").get(id) as State | undefined;
      if (old && old.time >= time) return 204;
      const recovery = successes.has(type);
      const since = recovery ? null : (old?.since ?? time);
      this.db.prepare("INSERT OR REPLACE INTO railway_state VALUES (?, ?, ?, ?)").run(id, time, since, type);
      if (recovery && old?.since == null) return 204;
      const label = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 100);
      const clock = new Date(time).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" });
      let detail = failures.get(type);
      if (metric) detail = `${metric.name} · превышен порог${metric.threshold}.`;
      if (recovery && old?.since != null) {
        const resolved =
          source === "Monitor"
            ? `${metric?.name ?? "Метрика"} · значение в норме`
            : source === "VolumeAlert"
              ? "Предупреждение о заполнении диска снято"
              : old.reason === "Deployment.failed"
                ? "Деплой прошёл успешно"
                : "Запуск восстановлен по данным Railway";
        const duration = Math.floor((time - old.since) / 1000);
        detail = `${resolved}. Прошло ${Math.floor(duration / 60)} мин ${duration % 60} с.`;
      }
      const path = source === "Monitor" ? "/observability" : volumeOnly ? "" : "/service/" + service.id;
      const url = `https://railway.com/project/${project.id}${path}?environmentId=${environment.id}`;
      const text = [
        `${recovery ? "✅" : "🚨"} Railway · ${label(project.name)} · ${label(service.name)}`,
        stage(project.name, label(environment.name), service.name),
        `${clock} МСК`,
        detail,
        url,
      ].join("\n");
      const env = stage(project.name, label(environment.name), service.name);
      return this.enqueue({ key: `${id}:${type}:${this.feed && type === "Deployment.crashed" ? time : since ?? time}`, text, signal: {
        group: id, kind: recovery ? old?.reason ?? type : metric?.key ?? type, time, resolved: recovery,
        label: [label(project.name), label(environment.name), label(service.name)].join(" · "),
        test: env.startsWith("🧪")
      } }, now);
    })();
  }
}
