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
    const volumeOnly = !resource.service && type.startsWith("VolumeAlert.");
    const service = volumeOnly ? resource.volume : resource.service;
    const time = Date.parse(timestamp);
    if (!Number.isFinite(time) || time > now + 300_000 || time < now - 86_400_000) return 400;
    for (const item of [project, environment, service]) {
      if (
        typeof item?.id !== "string" ||
        !/^[\w-]{1,80}$/.test(item.id) ||
        typeof item.name !== "string" ||
        !item.name.trim()
      )
        return 400;
    }
    const source = type.split(".")[0];
    const component =
      source === "Monitor"
        ? (resource.monitor?.id ?? event.details?.monitorId)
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
      if (recovery && old?.since != null) {
        const resolved =
          source === "Monitor"
            ? "Метрика вернулась в норму"
            : source === "VolumeAlert"
              ? "Предупреждение о заполнении диска снято"
              : old.reason === "Deployment.failed"
                ? "Деплой прошёл успешно"
                : "Запуск восстановлен по данным Railway";
        const duration = Math.floor((time - old.since) / 1000);
        detail = `${resolved}. Прошло ${Math.floor(duration / 60)} мин ${duration % 60} с.`;
      }
      const url = `https://railway.com/project/${project.id}${volumeOnly ? "" : "/service/" + service.id}?environmentId=${environment.id}`;
      const text = [
        `${recovery ? "✅" : "🚨"} Railway · ${label(project.name)} · ${label(service.name)}`,
        stage(project.name, label(environment.name), service.name),
        `${clock} МСК`,
        detail,
        url,
      ].join("\n");
      return this.enqueue({ key: `${id}:${type}:${since ?? time}`, text }, now);
    })();
  }
}
