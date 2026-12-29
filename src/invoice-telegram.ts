import { randomBytes } from "node:crypto";
import { Markup, type Telegraf } from "telegraf";
import { currentMonth, monthLabel, selectedMonth } from "./month.js";
import { readPdf, maxPdf } from "./invoice-plane.js";
import type { Invoices } from "./invoices.js";

export const invoiceHelp = "Пришли инвойс PDF-файлом до 16 МБ в личку боту, затем выбери месяц и подписку. Для более раннего месяца укажи в подписи месяц и год в формате ММ.ГГГГ.";
type Pending = { chat: string; login: string; file: string; name: string; expires: number; options: {month: string; service: string}[] };

export function periods(caption: string, month = currentMonth()) {
  const match = caption.match(/(?:^|\s)(\d{1,2})[./-](20\d\d)(?=\s|$)/);
  if (match) {
    const requested = match[2] + "-" + match[1].padStart(2, "0");
    return selectedMonth(requested) === requested ? [requested] : [];
  }
  const previous = new Date(Date.parse(month + "-01T00:00:00Z") - 1).toISOString().slice(0,7);
  return [month, previous];
}

export function registerInvoiceUploads(bot: Telegraf, invoices: Invoices) {
  const pending = new Map<string, Pending>();
  const denied = "Загрузка доступна участникам сбора. Попроси администратора проверить твой Telegram ID.";
  bot.command("invoice", ctx => ctx.reply(invoiceHelp));
  bot.on("document", async ctx => {
    if (ctx.chat.type !== "private" || ctx.from.id !== ctx.chat.id) return;
    const chat = String(ctx.chat.id);
    const person = invoices.uploader(chat);
    if (!person) return ctx.reply(denied);
    const doc = ctx.message.document;
    if (!doc.file_size || doc.file_size > maxPdf || !/\.pdf$/i.test(doc.file_name ?? "") ||
      (doc.mime_type && !["application/pdf","application/octet-stream"].includes(doc.mime_type))) return ctx.reply(invoiceHelp);
    const months = periods(ctx.message.caption ?? "");
    if (!months.length) return ctx.reply("Проверь месяц в подписи и отправь PDF ещё раз.");
    for (const [id, row] of pending) if (row.expires <= Date.now()) pending.delete(id);
    if ([...pending.values()].filter(row => row.chat === chat).length >= 25) return ctx.reply("Сначала выбери месяц для предыдущих файлов.");
    const id = randomBytes(12).toString("hex");
    const options = months.flatMap(month => (person.subscriptions.length ? person.subscriptions : [""]).map(service => ({month,service})));
    pending.set(id, {chat,login:person.login,file:doc.file_id,name:doc.file_name!,expires:Date.now()+900000,options});
    setTimeout(() => pending.delete(id), 900000).unref();
    const rows = options.map(({month,service},i) => [Markup.button.callback([monthLabel(month),service].filter(Boolean).join(" · "), "pdf:"+id+":"+i)]);
    rows.push([Markup.button.callback("Отмена","pdf:"+id+":cancel")]);
    await ctx.reply("Куда загрузить инвойс? Выбери в течение 15 минут.", {
      reply_parameters: {message_id:ctx.message.message_id}, ...Markup.inlineKeyboard(rows),
    });
  });
  bot.action(/^pdf:([a-f0-9]{24}):(\d+|cancel)$/, async ctx => {
    if (ctx.chat?.type !== "private" || ctx.chat.id !== ctx.from.id) return;
    const [,id,index] = ctx.match;
    const row = pending.get(id);
    if (!row || row.chat !== String(ctx.chat.id) || row.expires <= Date.now()) {
      return ctx.answerCbQuery("Кнопка больше неактивна. Если файл не загружен, отправь его заново.", {show_alert:true});
    }
    pending.delete(id);
    await ctx.answerCbQuery().catch(()=>{});
    const edit = (text: string) => ctx.editMessageText(text, {reply_markup:{inline_keyboard:[]}}).catch(()=>ctx.reply(text));
    if (index === "cancel") return edit("Загрузка отменена.");
    const choice = row.options[Number(index)];
    if (!choice || invoices.uploader(row.chat)?.login !== row.login) return edit(denied);
    await edit("Проверяю PDF и загружаю в Plane…");
    let result: string;
    try {
      const url = await ctx.telegram.getFileLink(row.file);
      if (url.origin !== "https://api.telegram.org" || !url.pathname.startsWith("/file/bot")) throw Error();
      const pdf = await readPdf(await fetch(url,{redirect:"error",signal:AbortSignal.timeout(20000)}));
      const saved = await invoices.upload(row.chat,row.login,choice.month,choice.service,row.name,pdf);
      result = saved
        ? "✅ Инвойс загружен в Plane · " + [monthLabel(choice.month),choice.service].filter(Boolean).join(" · ")
        : "Этот PDF уже есть в Plane за " + monthLabel(choice.month) + ". Повторно не загружал.";
    } catch {
      result = "Не удалось подтвердить загрузку. Проверь PDF, месяц и подписку, затем отправь файл ещё раз. Если ошибка повторится, напиши администратору.";
    }
    await edit(result);
  });
}
