import {readFileSync, writeFileSync, renameSync} from "node:fs";
import {randomUUID} from "node:crypto";
import {join} from "node:path";

const marker = /<!-- live-costs -->[\s\S]*?<!-- end-live-costs -->/;
const money = value => new Intl.NumberFormat("ru-RU", {style:"currency", currency:"USD"}).format(value/100);
const date = value => new Intl.DateTimeFormat("ru-RU",{dateStyle:"medium",timeZone:"UTC"}).format(new Date(value));
const updated = value => new Intl.DateTimeFormat("ru-RU",{dateStyle:"short",timeStyle:"short",timeZone:"Europe/Moscow"}).format(new Date(value))+" МСК";

export function renderLive(snapshot, now = Date.now()) {
  const lines = [];
  const {railway,openai,gemini} = snapshot;
  if (gemini?.data && /^\d{4}-\d{2}$/.test(gemini.data.month)) {
    const stale = gemini.error || now-Date.parse(gemini.at)>7200000;
    const ils = amount => new Intl.NumberFormat("ru-RU",{style:"currency",currency:"ILS"}).format(amount/100);
    lines.push(`<section><h2>Gemini API · ${gemini.data.month}</h2>
      <div class="stat-line"><span>По данным экспорта Google</span><strong>${ils(gemini.data.current)}</strong></div>
      <p>${gemini.data.accounts.map((a,i)=>"№"+(i+1)+" · "+ils(a)).join(" &nbsp; ")}</p>
      <p class="muted">${stale ? "Обновление задерживается. Последняя проверка" : "Проверено"} ${updated(gemini.at)}. Выгрузка поступает с задержкой. В итог повторно не входит.</p></section>`);
  } else if (gemini?.error) lines.push("<p>Gemini API · данные по трём счетам BigQuery пока недоступны.</p>");
  if (openai?.data && /^\d{4}-\d{2}$/.test(openai.data.month)) {
    const stale = openai.error || now-Date.parse(openai.at)>3600000;
    lines.push(`<section><h2>OpenAI API · ${openai.data.month} UTC</h2>
      <div class="stat-line"><span>С начала месяца</span><strong>${money(openai.data.current)}</strong></div>
      <p class="muted">${stale ? "Обновление задерживается. Последние данные" : "Обновлено"} ${updated(openai.at)}. Предварительная сумма, в итог повторно не входит.</p></section>`);
  } else if (openai?.error) lines.push("<p>OpenAI · отчёт пока недоступен.</p>");
  if (railway?.data) {
    const {start,end,current,estimate} = railway.data;
    const stale = railway.error || now-Date.parse(railway.at)>3600000 || Date.parse(end)<=now;
    lines.push(`<section><h2>Railway · ${date(start)} – ${date(end)}</h2>
      <div class="stat-line"><span>Начислено</span><strong>${money(current)}</strong></div>
      <div class="stat-line"><span>Прогноз за период</span><strong>${money(estimate)}</strong></div>
      <p class="muted">${stale ? "Обновление задерживается. Последние данные" : "Обновлено"} ${updated(railway.at)}. Отдельно от инвойсов за календарный месяц.</p></section>`);
  } else if (railway?.error) lines.push("<p>Railway · отчёт пока недоступен.</p>");
  return "<!-- live-costs -->"+lines.join("")+"<!-- end-live-costs -->";
}

function replaceFile(path, contents) {
  const tmp = path+"."+randomUUID();
  writeFileSync(tmp,contents,{mode:0o600,flag:"wx"});
  renameSync(tmp,path);
}

export function publish(dir,snapshot) {
  const file = join(dir,"admin.html");
  const page = readFileSync(file,"utf8");
  if (!page.includes("<main>")) throw Error("Invalid local report");
  const block = renderLive(snapshot);
  const next = marker.test(page) ? page.replace(marker,block) : page.replace("<main>","<main>"+block);
  replaceFile(join(dir,"live.json"),JSON.stringify(snapshot));
  replaceFile(file,next);
}

export async function refreshLive(dir,collectors) {
  let snapshot = {};
  try { snapshot = JSON.parse(readFileSync(join(dir,"live.json"),"utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const failed = [];
  await Promise.all(Object.entries(collectors).map(async ([name, collect])=>{
    try {
      const data = await collect();
      snapshot[name] = {data,at:new Date().toISOString()};
    } catch {
      snapshot[name] = {...snapshot[name],error:true};
      failed.push(name);
    }
  }));
  publish(dir,snapshot);
  return failed;
}
