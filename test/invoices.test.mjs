import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { Invoices, dueMonth, invoiceMessageOptions } from "../dist/invoices.js";
import { PlaneInvoices, billingMonth, board } from "../dist/invoice-plane.js";
import { handleAdmin } from "../dist/admin.js";

const month = "2026-01";
const file = (id, name, login = "CharricK") => ({id, name, login, issue: 1, issueId: "test"});
const source = {
  files: async () => [file("a","ClaudeMaxim.pdf"),file("b","unknown.pdf"),file("c","copy.pdf")],
  members: async () => new Map([["id","new_user"]]),
  pdf: async f => Buffer.from(f.id === "a" ? "%PDF-one" : "%PDF-two"),
};
const form = fields => new URLSearchParams({month,...fields});
const save = (invoices, fields) => invoices.update(form({action:"person",existing:"1",name:"Max",login:"CharricK",subscriptions:"Claude,Codex",chat:"123",active:"1",...fields}),month);
const enable = invoices => invoices.update(form({action:"settings",enabled:"1",summaryChat:"999"}),month);

test("invoice period uses the card date, otherwise creation in Minsk", () => {
  for (const [name, expected] of [["Invoice 12.2026","2026-12"],["invoice 12-10-2026","2026-10"],["2026-03","2026-03"],["нет даты","2026-02"]]) {
    assert.equal(billingMonth({ name, created_at:"2026-01-31T21:00:00Z" }),expected);
  }
  assert.equal(dueMonth(new Date("2026-02-28T08:59Z")),null);
  assert.equal(dueMonth(new Date("2026-02-28T09:00Z")),"2026-02");
  assert.equal(dueMonth(new Date("2024-02-28T09:00Z")),null);
  assert.equal(dueMonth(new Date("2024-02-29T09:00Z")),"2024-02");
  assert.equal(dueMonth(new Date("2026-01-29T21:00Z")),null);
});

test("permissions, individual requirements, assignments, pause, ZIP and duplicate content", async () => {
  const invoices = new Invoices(":memory:",source,assert.fail);
  const view = await invoices.view(month);
  assert.equal(view.people.length,7);
  const max = async () => (await invoices.view(month)).people.find(p=>p.login==="CharricK");
  assert.deepEqual((await max()).missing,["Codex"]);
  await save(invoices,{name:"../../Max"});
  await assert.rejects(save(invoices,{chat:"-234"}));
  await assert.rejects(save(invoices,{subscriptions:"Claude,claude"}));
  await assert.rejects(save(invoices,{login:"kirsvano"}));
  await save(invoices,{existing:"",login:"new_user",chat:"",active:"",subscriptions:""});
  assert.equal((await invoices.view(month)).people.find(p=>p.login==="new_user").active,false);
  const assign = subscription => invoices.update(form({action:"assign",id:"b",subscription}),month);
  await assert.rejects(assign("Other"));
  await assign("Codex");
  assert.deepEqual((await max()).missing,[]);
  const names = Object.keys(unzipSync((await invoices.download(month,"zip")).bytes));
  assert.equal(names.length,2);
  assert.ok(names.every(n=>!n.includes("/")&&!n.includes("..")));
  await assign("-");
  assert.deepEqual((await max()).missing,["Codex"]);
  await invoices.update(form({action:"assign",id:"c",subscription:"-"}),month);
  assert.equal(Object.keys(unzipSync((await invoices.download(month,"zip")).bytes)).length,1);
  assert.equal((await invoices.download(month,"c")).bytes.toString(),"%PDF-two");
  await assert.rejects(invoices.download(month,"foreign"));
});

test("private monthly reminders skip completed and paused users, survive concurrent check and restart",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"invoice-test-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const calls=[];
  const open=()=>new Invoices(join(dir,"state.sqlite"),{...source,files:async()=>[...await source.files(),file("d","x.pdf","kirsvano")]},async(...args)=>calls.push(args));
  const invoices=open();
  await save(invoices,{});
  await save(invoices,{login:"kirsvano",subscriptions:"",chat:"124"});
  await save(invoices,{login:"byreham",subscriptions:"",chat:"125",active:""});
  await save(invoices,{login:"filverem",subscriptions:"",chat:"126"});
  const now=new Date("2026-01-29T09:00Z");
  await invoices.tick(now);
  assert.equal(calls.length,0);
  await enable(invoices);
  await Promise.all([invoices.tick(now),invoices.tick(now)]);
  await open().tick(now);
  assert.deepEqual(calls.map(x=>x[0]),["123","126","999"]);
  assert.match(calls[0][1],/Codex/);
  assert.doesNotMatch(calls[0][1],/Claude/);
  assert.equal(calls[1][1], `Привет! 👋 Напоминаю, что нужно загрузить инвойсы за январь по рабочим подпискам.

Пришли PDF прямо сюда с подписью 01.2026 и подтверди загрузку кнопкой. Можно также загрузить инвойсы в Plane в формате PDF.

Спасибо!`);
  for (const [,text] of calls.slice(0,2)) {
    const [link] = invoiceMessageOptions(text).entities;
    assert.equal(text.slice(link.offset,link.offset + link.length), "Plane");
    assert.equal(link.url, board);
  }
  assert.deepEqual(invoiceMessageOptions(calls[2][1]).entities, []);
});

test("Plane failure never triggers false reminders, failed Telegram allows manual retry",async()=>{
  let failed=true, sends=0;
  const invoices=new Invoices(":memory:",{...source, files:async()=>{if(failed)throw Error();return []}},async()=>{if(++sends===1)throw Error()});
  await save(invoices,{});
  await enable(invoices);
  const now=new Date("2026-01-29T09:00Z");
  await invoices.tick(now);
  assert.equal(sends,0);
  failed=false;
  await invoices.tick(now);
  assert.equal(sends,2);
  const retry=()=>invoices.update(form({action:"remind",login:"CharricK"}),month);
  await retry();
  await assert.rejects(retry());
  assert.equal(sends,3);
});

test("Plane uses pagination, filters pending files, never forwards API key to storage",async()=>{
  const id="00000000-0000-0000-0000-000000000001";
  let redirect="/uploads/test.pdf";
  const client=new PlaneInvoices("test",async(url, init)=>{
    const path=new URL(url).pathname;
    if(path.startsWith("/uploads/")) { assert.equal(init.headers,undefined);return new Response("%PDF-data"); }
    assert.equal(init.headers["X-API-Key"],"test");
    if(path.endsWith("members/"))return Response.json([{id,display_name:"alice"}]);
    if(path.endsWith("work-items/"))return Response.json(String(url).includes("?cursor=")?{results:[{name:"01.2026",id,sequence_id:1}]}:{results:[],next_cursor:"1:2:3",next_page_results:true});
    if(path.endsWith("attachments/"))return Response.json([false,true].map(is_uploaded=>({id,is_uploaded,created_by:id,attributes:{name:"test.pdf"}})));
    return new Response(null,{status:302,headers:{location:redirect}});
  });
  const files=await client.files(month);
  assert.equal(files.length,1);
  assert.equal(files[0].login,"alice");
  assert.equal((await client.pdf(files[0])).toString(),"%PDF-data");
  redirect="https://invalid.example/uploads/a";
  await assert.rejects(client.pdf(files[0]));
});

test("admin protects invoice views, downloads and POST, escapes filenames",async t=>{
  const invoices=new Invoices(":memory:",{...source,files:async()=>[file("a","<img>.pdf")]},assert.fail);
  const config={invoices,email:"test",sessionSecret:"test",passwordHash:"test"};
  const server=createServer((req,res)=>void handleAdmin(req,res,{},config));
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(()=>server.close());
  const url="http://127.0.0.1:"+server.address().port+"/admin/invoices?month="+month;
  const session=(Date.now()+60000)+".nonce";
  const sign=value=>createHmac("sha256","test").update(value).digest("hex");
  const headers={cookie:"admin_session="+session+"."+sign(session)};
  assert.equal((await fetch(url+"&download=zip",{redirect:"manual"})).status,303);
  const html=await (await fetch(url,{headers})).text();
  assert.match(html,/&lt;img&gt;.pdf/);
  assert.match(html,/Скачать ZIP/);
  const post=csrf=>fetch(url,{method:"POST",headers,redirect:"manual",body:form({action:"settings",csrf,enabled:"1"})});
  assert.equal((await post("bad")).status,403);
  assert.equal((await post(sign(session))).status,303);
  assert.equal((await invoices.view(month)).enabled,true);
  const costs=url.replace("/invoices","/costs");
  assert.equal((await fetch(costs,{redirect:"manual"})).status,303);
  const saveCost=csrf=>fetch(costs,{method:"POST",headers,redirect:"manual",body:form({action:"save",csrf,account:"<test>",service:"AWS",estimate:"10"})});
  assert.equal((await saveCost("bad")).status,403);
  assert.equal((await saveCost(sign(session))).status,303);
  assert.match(await (await fetch(costs,{headers})).text(), /&lt;test&gt;/);
  const download=await fetch(url+"&download=zip",{headers});
  assert.equal(download.headers.get("content-type"),"application/zip");
  assert.equal(download.headers.get("cache-control"),"no-store");
});

test("private start retries only a failed current reminder after checking Plane again", async () => {
  const calls = [];
  let complete = false;
  const invoices = new Invoices(":memory:", {
    ...source, files: async () => complete ? [file("a","Claude.pdf"), file("b","Codex.pdf")] : [],
  }, async chat => {
    calls.push(chat);
    if (calls.length === 1) throw Error("403");
  });
  await save(invoices, {});
  await enable(invoices);
  await invoices.tick(new Date("2026-01-29T09:00Z"));
  const start = () => invoices.retryOnStart("123", month);
  await invoices.retryOnStart("777", month);
  await invoices.retryOnStart("123", "2026-02");
  complete = true;
  await start();
  complete = false;
  await invoices.update(form({action:"settings", enabled:"0"}), month);
  await start();
  await enable(invoices);
  assert.deepEqual(calls, ["123","999"]);
  await Promise.all([start(), start()]);
  await start();
  assert.deepEqual(calls, ["123","999","123"]);
});

test("bot evidence follows the chat across months and restarts, reminders follow the selected month", async t => {
  const dir = mkdtempSync(join(tmpdir(), "invoice-chat-"));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  let forbidden = false;
  const open = () => new Invoices(join(dir,"state.sqlite"), source, async () => {
    if (forbidden) throw {response:{error_code:403}};
  });
  const invoices = open();
  await save(invoices, {});
  const row = async (period = month) => (await invoices.view(period)).people.find(p=>p.login==="CharricK");
  const remind = period => invoices.update(form({action:"remind",login:"CharricK"}), period);
  assert.equal((await row()).bot, null);
  await remind(month);
  assert.deepEqual((await row()).bot, {available:1,startedAt:null});
  const feb = "2026-02";
  assert.equal((await row(feb)).sent, "");
  forbidden = true;
  await assert.rejects(remind(feb));
  invoices.recordChat("123", "verified");
  assert.equal((await row()).bot.available, 0);
  invoices.recordChat("123", "start");
  const first = (await row()).bot.startedAt;
  assert.ok(first);
  invoices.recordChat("123", "start");
  const reopened = open();
  const {invoiceView} = await import("../dist/invoice-view.js");
  const html = async period => invoiceView(await reopened.view(period),"",s=>s);
  assert.match(await html(month), /Активирован · \/start/);
  assert.match(await html(month), /Напоминаний за январь .*отправлено 1/);
  assert.match(await html(feb), /Напоминаний за февраль .*отправлено 0/);
  assert.match(await html(feb), /Ошибка отправки/);
  assert.equal((await row()).bot.startedAt, first);
  await save(invoices,{chat:"456"});
  assert.equal((await row()).bot,null);
  assert.equal((await row()).sent,"Отправлено");
});

test("bulk reminders recheck uploads, preserve prior successes and consume the form once",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"bulk-invoices-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const calls=[];
  let offline=false, complete=false, fail=false;
  const open=()=>new Invoices(join(dir,"db.sqlite"),{...source,files:async period=>{
    if(offline) throw Error();
    const files=[file("1","Claude.pdf")];
    if(complete && period===month) files.push(file("2","x.pdf","kirsvano"));
    return files;
  }},async(chat,text)=>{
    calls.push([chat,text]);
    if(fail && chat==="123") throw Error();
  });
  const inv=open();
  await save(inv,{});
  await save(inv,{login:"kirsvano",subscriptions:"",chat:"124"});
  await save(inv,{login:"filverem",subscriptions:"",chat:"125"});
  await save(inv,{login:"byreham",chat:"126",active:""});
  await inv.update(form({action:"remind",login:"CharricK"}),month);
  const {invoiceView}=await import("../dist/invoice-view.js");
  const bulk=async()=>{
    const html=invoiceView(await inv.view(month),"",s=>s);
    const body=form({action:"remind-all",revision:html.match(/name="revision" value="([^"]+)"/)[1]});
    for(const [,key] of html.matchAll(/name="target" value="([^"]+)"/g)) body.append("target",key);
    return body;
  };
  const initial=await bulk();
  assert.equal(initial.getAll("target").length,3);
  offline=true;
  await assert.rejects(inv.update(initial,month));
  assert.equal(calls.length,1);
  offline=false;
  complete=true;
  const first=inv.update(initial,month);
  await assert.rejects(inv.update(initial,month));
  await first;
  assert.deepEqual(calls.map(c=>c[0]),["123","123","125"]);
  assert.match(calls[1][1],/за январь.*\n.*Codex/);
  assert.doesNotMatch(calls[1][1],/Claude/);
  assert.match((await inv.view(month)).batch.result,/Отправлено 2 из 2.*пропущено 1/);
  await assert.rejects(open().update(initial,month));
  fail=true;
  await inv.update(await bulk(),month);
  const view=await inv.view(month);
  assert.match(view.batch.result,/Отправлено 1 из 2.*Не отправлено: Max/);
  assert.equal(view.people.find(p=>p.login==="CharricK").sent,"Отправлено");
  assert.equal((await inv.view("2026-02")).batch.result,"");
  assert.equal(calls.length,5);
});
