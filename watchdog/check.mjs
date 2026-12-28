import { pathToFileURL } from "node:url";

const day = 86400000;
const chat = -5208703827;
const url = "http://jokebote.railway.internal:3000/health/traffic-summary";

export async function check({ now = Date.now(), request = fetch, token = process.env.BOT_TOKEN,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const bucket = Math.floor((now - 6 * 3600000) / day) * day + 6 * 3600000;
  const commissioning = bucket < Date.UTC(2026, 11, 29, 6);
  const telegram = async (method, body) => {
    if (!token) throw Error("Telegram configuration missing");
    const response = await request("https://api.telegram.org/bot" + token + "/" + method, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(12000),
      headers: {"content-type":"application/json"}, body: JSON.stringify({chat_id:chat, ...body}),
    });
    const data = await response.json();
    if (!response.ok || !data.ok) throw Error("Telegram request failed");
    return data.result;
  };
  let reason;
  for (let n = 0; n < 3; n++) {
    if (n) await sleep(15000);
    try {
      const response = await request(url, {redirect:"error", signal:AbortSignal.timeout(8000)});
      if (!response.ok) throw Error("unavailable");
      const {bucket: received, state} = await response.json();
      if (received === bucket && (state === "ok" || state === "reported")) return state;
      if (commissioning && received === bucket && state === "initial") {
        const target = await telegram("getChat", {});
        if (target.id !== chat || target.title !== "SENTRY") throw Error("wrong destination");
        return "commissioned";
      }
      reason = "Нет подтверждения проверки за сегодня. Проверьте сводку в группе и очередь бота.";
    } catch {
      reason = "Бот не отвечает на проверку. Проверьте manager_LTD в Railway и наличие сводки в группе.";
    }
  }
  if (commissioning) throw Error("Commissioning failed");
  const date = new Date(bucket).toLocaleDateString("ru-RU", { timeZone: "Europe/Moscow" });
  const text = "⚠️ SENTRY · Независимая проверка\nСводка трафика за " + date + " к 09:00 МСК\n" + reason;
  const receipt = await telegram("sendMessage", {text});
  if (receipt.chat.id !== chat || receipt.text !== text) throw Error("Unexpected receipt");
  return "alerted";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  check().then(result => console.log("Traffic watchdog", result)).catch(() => {
    console.error("Traffic watchdog failed. Check private connectivity and Telegram delivery.");
    process.exitCode = 1;
  });
}
