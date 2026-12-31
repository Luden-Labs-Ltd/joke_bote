import "./inbound.js";
import { museumAlert } from "./museum-alert.js";
import { stage } from "./railway.js";
import { AlertQueue, type Alert } from "./alert-queue.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";


function numericId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) value = String(value);
  if (typeof value === "string" && /^[1-9]\d{0,19}$/.test(value)) return value;
}

function label(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 100) : "";
}

// Match known symptoms locally. Never forward raw exception values, log lines or queries.
function symptom(...fields: unknown[]): string | undefined {
  const text = fields.filter((value) => typeof value === "string").map(value => value.slice(0, 1000)).join(" ");
  const status = text.match(/\b(?:http(?:\/\d\.\d)?|status(?:_code| code)?|response code)[:= ]+(4\d\d|5\d\d)\b/i)?.[1];
  if (status) {
    const meaning: Record<string, string> = {
      "401": "Запрос не прошёл авторизацию",
      "403": "Сервер запретил доступ",
      "404": "Сервер не нашёл запрошенный ресурс",
      "429": "Сервис ограничил частоту запросов",
      "502": "Шлюз получил некорректный ответ",
      "503": "Сервис временно недоступен",
      "504": "Шлюз не дождался ответа сервиса",
    };
    return `${meaning[status] ?? (status.startsWith("5") ? "Сбой на стороне сервера" : "Сервер отклонил запрос")} (HTTP ${status}).`;
  }
  if (/ECONNREFUSED/.test(text)) return "Сервис отклонил подключение.";
  if (/ECONNRESET/.test(text)) return "Соединение прервалось во время обмена данными.";
  if (/ENOTFOUND|EAI_AGAIN/.test(text)) return "Не удалось определить адрес сервера через DNS.";
  if (/timeout|timed out|ETIMEDOUT/i.test(text)) return "Операция не завершилась за отведённое время.";
  if (/out of memory|OutOfMemoryError/i.test(text)) return "Приложению не хватило памяти.";
  if (/cannot read propert|NullPointerException/i.test(text)) return "Код обратился к отсутствующему объекту.";
  if (/NetworkError|failed to fetch|network request failed/i.test(text)) return "Приложение не смогло выполнить сетевой запрос.";
  if (/SyntaxError.*JSON|JSON.*parse/i.test(text)) return "Не удалось разобрать данные в формате JSON.";
  if (/\bTypeError\b/.test(text)) return "Операция получила значение неподходящего типа (TypeError).";
  if (/\bReferenceError\b/.test(text)) return "Код обратился к недоступной переменной (ReferenceError).";
}

function metricSummary(description: unknown, query: unknown): string {
  const count = typeof description === "string" && description.match(/^(\d+) events? in the last (\d+) minutes?\b/i);
  const period = count ? `За ${count[2]} мин. зарегистрировано событий: ${count[1]}.` : "Превышен критический порог.";
  const detail = symptom(query);
  return `${period} ${detail ? "Фильтр правила: " + detail : "В сводке нет конкретной причины."}`;
}

function trafficAlert(event: {message?:unknown;title?:unknown;logentry?:{formatted?:unknown};tags?:unknown},issue:string, now:number):Alert|undefined {
  const message=[event.message,event.title,event.logentry?.formatted].find(x=>typeof x==="string"&&x.startsWith("LLTraffic1 "));
  if(typeof message!=="string")return;
  const fields=/^LLTraffic1 (source|auth|distributed|surge|normal|test) (\d{1,10}) (\d{1,5}) (\d{1,10}) (\d{1,10}) (-|[a-f0-9]{12})$/.exec(message);
  if(!fields)return;
  const [,kind,total,count,denied,hits,source]=fields;
  const tags=event.tags;
  const tag=(key:string)=>{
    const v=Array.isArray(tags)?tags.find(pair=>Array.isArray(pair)&&pair[0]===key)?.[1]:(tags as Record<string,unknown>|undefined)?.[key];
    return typeof v==="string"&&/^[a-zA-Z0-9@ _()./-]{1,80}$/.test(v)?v:"";
  };
  const project=tag("traffic_project"), service=tag("traffic_service");
  const env=tag("traffic_environment")||tag("environment");
  if(!project||!service||!env)return;
  const headings:Record<string,string>={
    distributed:"🚨 Возможная DDoS-атака · распределённый всплеск",
    surge:"📈 Всплеск входящих запросов",
    auth:"⚠️ Много отказов в доступе (401/403)",
    source:"⚠️ Высокая активность одного источника",
    normal:"✅ Нагрузка вернулась в норму",
    test:"🧪 ТЕСТ · Проверка уведомлений, атаки нет"
  };
  const environment=stage(project,env,service);
  return {signal:{ group:JSON.stringify(["traffic",project,service,env]),kind,time:now,
    label:[project,env,service].join(" · "),test:environment.startsWith("🧪")||kind==="test",resolved:kind==="normal" },
    key:`traffic:${project}:${service}:${env}:${kind}:${issue}`,text:[
    headings[kind],`${project} · ${service}`,stage(project,env,service),
    new Date(now).toLocaleString("ru-RU",{timeZone:"Europe/Moscow"})+" МСК",
    `За интервал до 60 с: запросов ${total}, источников ${count==="4096"?"≥":""}${count}, отказов ${denied}.`,
    source!=="-"&&`Источник #${source} · ${hits} ${kind==="auth"?"отказов":"запросов"}`,
    issue && `https://ludenlabs.sentry.io/issues/${issue}/`
  ].filter(Boolean).join("\n")};
}

function projectTitle(id: string | undefined, slug: unknown) {
  let name = label(slug);
  if (!name && id) {
    try {
      const projects = JSON.parse(process.env.SENTRY_PROJECT_NAMES || "{}");
      name = label(projects[id]);
    } catch {
      // Invalid optional configuration must not suppress incident delivery.
    }
  }
  return name ? "Проект " + name : id ? "Проект #" + id : "";
}

function parseAlert(resource: string, body: Buffer, now: number): Alert | undefined {
  const payload = JSON.parse(body.toString("utf8"));
  const data = payload?.data;
  if (resource === "event_alert" && payload?.action === "triggered") {
    const event = data?.event;
    const issue = numericId(event?.issue_id);
    if (!issue || (event.level !== "fatal" && event.level !== "error")) return;
    const traffic = trafficAlert(event, issue, now);
    if (traffic) return traffic;
    const project = numericId(event.project);
    const exception = Array.isArray(event.exception?.values) ? event.exception.values.at(-1) : undefined;
    const summary = symptom(exception?.type, exception?.value, event.metadata?.type, event.metadata?.value,
      event.title, event.message, event.logentry?.formatted) ?? "Тип сбоя не распознан. Подробности в Sentry.";
    const projectName = projectTitle(project, event.project_slug ?? data.project?.slug);
    const env = label(event.environment ?? (Array.isArray(event.tags) ? event.tags.find((t:unknown)=>Array.isArray(t)&&t[0]==="environment")?.[1] : event.tags?.environment));
    return {
      signal:{group:"issue:"+issue+":"+env,kind:event.level,time:now,label:[projectName,env,summary].filter(Boolean).join(" · "),test:stage(projectName,env,"").startsWith("🧪")},
      key: `issue:${issue}:${event.level}:${env}`,
      text: [
        `🚨 Sentry · ${event.level.toUpperCase()}`,
        label(data.triggered_rule),
        summary,
        projectTitle(project, event.project_slug ?? data.project?.slug),
        `https://ludenlabs.sentry.io/issues/${issue}/`,
      ].filter(Boolean).join("\n"),
    };
  }
  if (resource === "metric_alert" && payload?.action === "resolved") {
    const incident = data?.metric_alert;
    const id = numericId(incident?.id);
    const projects = Array.isArray(incident?.projects) ? incident.projects.slice(0, 5).map(label).join(", ") : "";
    if(id) return {key:"resolved:"+id,text:"",signal:{group:"incident:"+id,kind:"critical",time:now,label:projects || "Sentry",test:stage(projects,label(incident.environment),"").startsWith("🧪"),resolved:true}};
  }
  if (resource === "metric_alert" && payload?.action === "critical") {
    const incident = data?.metric_alert;
    const id = numericId(incident?.id);
    const identifier = numericId(incident?.identifier);
    if (!id || !identifier) return;
    const projects = Array.isArray(incident.projects) ? incident.projects.slice(0, 5).map(label).join(", ") : "";
    return {
      signal:{group:"incident:"+id,kind:"critical",time:now,label:projects || "Sentry",test:stage(projects,label(incident.environment),"").startsWith("🧪")},
      key: `incident:${id}`,
      text: [
        "🚨 Sentry · CRITICAL",
        label(incident.alert_rule?.name) || "Превышен порог ошибок",
        projects || "Sentry",
        metricSummary(data.description_text, incident.alert_rule?.query),
        `https://ludenlabs.sentry.io/alerts/${identifier}/`,
      ].filter(Boolean).join("\n"),
    };
  }
}


export class SentryAlerts extends AlertQueue {
  constructor(file: string, private readonly secret: string, chats: Set<number>) {
    super(file, chats);
  }

  trafficUrl?: (origin: string) => string | undefined;

  receiveTraffic(headers: IncomingHttpHeaders, body: Buffer, now = Date.now()): number {
    const signature = headers["x-traffic-signature"];
    const master = process.env.TRAFFIC_SIGNING_ROOT;
    if (!master || !process.env.TRAFFIC_ORIGINS) return 503;
    if (typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature)) return 401;
    if (body.length > 512) return 413;
    try {
      const { origin, time, message } = JSON.parse(body.toString("utf8"));
      if (typeof origin !== "string" || !Number.isSafeInteger(time) || Math.abs(time - now) > 120000) return 401;
      const key = createHmac("sha256", master).update("traffic-v1/" + origin).digest("hex");
      const expected = createHmac("sha256", key).update(body).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) return 401;
      const registry = JSON.parse(process.env.TRAFFIC_ORIGINS);
      if (!Object.hasOwn(registry, origin)) return 403;
      const [traffic_project, traffic_service, traffic_environment] = registry[origin];
      if (typeof message === "string" && message.startsWith("LLAdmin1 ")) {
        if (traffic_project !== "museum" || traffic_service !== "museum-api" ||
            traffic_environment !== "production") return 403;
        const security = museumAlert(message, now);
        if (!security) return 400;
        return this.enqueue(security, now);
      }
      const alert = trafficAlert({ message, tags: { traffic_project, traffic_service, traffic_environment } }, "", time);
      if (!alert) return 400;
      try {
        const url = this.trafficUrl?.(origin);
        if (url) alert.text += "\n" + url;
      } catch {
        console.warn("Traffic link unavailable");
      }
      if (this.feed) alert.key+=":"+signature;
      return this.enqueue(alert, now);
    } catch {
      return 400;
    }
  }

  receive(headers: IncomingHttpHeaders, body: Buffer, now = Date.now()): number {
    const signature = headers["sentry-hook-signature"];
    if (typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature)) return 401;
    const digest = createHmac("sha256", this.secret).update(body).digest();
    if (!timingSafeEqual(digest, Buffer.from(signature, "hex"))) return 401;

    const resource = headers["sentry-hook-resource"];
    if (resource !== "event_alert" && resource !== "metric_alert") return 204;
    let alert;
    try {
      alert = parseAlert(resource, body, now);
    } catch {
      return 400;
    }
    if (!alert || (!this.feed && !alert.text)) return 204;
    if (this.feed && (alert.key.startsWith("traffic:") || resource==="metric_alert")) alert.key+=":"+digest.toString("hex");
    return this.enqueue(alert, now);
  }
}
