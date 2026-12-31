import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Invoices } from "../dist/invoices.js";

const open = (path = ":memory:") => new Invoices(path, {}, assert.fail).costs;
const form = fields => new URLSearchParams({month:"2025-01", action:"save", account:"Test", service:"API", estimate:"10,01", ...fields});

test("separate accounts and partial estimates", () => {
  const costs = open();
  const {rows, history} = costs.view("2026-12");
  assert.deepEqual(history.at(-1), {month:"2026-12",total:50000,known:5,count:16});
  assert.deepEqual(rows.filter(r => r.estimate !== null).map(r=>r.account), ["Филипп","Влад","Максим","Иван","Luden Design"]);
  assert.deepEqual(rows.filter(r=>r.account==="Максим").map(r=>r.service), ["Claude Max","ChatGPT Plus"]);
  assert.ok(rows.filter(r=>r.service.startsWith("ChatGPT ")).every(r=>r.estimate===10000));
  assert.equal(rows.find(r=>r.service==="AWS").owner,"Миша");
  assert.equal(rows.filter(r=>r.service==="ChatGPT Pro").length,4);
  assert.equal(rows.filter(r=>r.account==="Luden Design" && r.owner==="Никита").length,2);
  assert.deepEqual(rows.filter(r=>r.account==="Luden Labs").map(r=>r.service), ["OpenAI API","Gemini API"]);
  assert.deepEqual(rows.filter(r=>r.pending).map(r=>[r.account,r.service]), [["Luden Design","ElevenLabs"]]);
});

test("month-specific actuals, price history, restart and validation", t => {
  const dir = mkdtempSync(join(tmpdir(),"costs-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,"db");
  const costs = open(path);
  costs.update(form({actual:"0"}));
  const id = costs.view("2025-01").rows[0].id;
  costs.update(form({id,month:"2025-03",estimate:"20",actual:"11.52"}));
  const restored = open(path);
  assert.deepEqual(restored.view("2025-04").history.map(h=>h.total),[0,0,0,1001,1152,2000]);
  for (const invalid of [{estimate:"-1"},{actual:"1.005"},{id:999},{month:"bad"},{service:"api"},{month:"2024-12"}]) {
    assert.throws(()=>restored.update(form(invalid)));
  }
  assert.throws(()=>restored.update(form({id,month:"2025-03",action:"remove"})));
  restored.update(form({id,month:"2025-04",action:"remove"}));
  assert.equal(restored.view("2025-04").rows.length,0);
  assert.equal(restored.view("2025-03").rows[0].actual,1152);
});

test("unconfirmed estimates are excluded until confirmed", () => {
  const costs = open();
  costs.update(form({pending:"1"}));
  const {rows,history} = costs.view("2025-01");
  assert.equal(history.at(-1).known,0);
  costs.update(form({id:rows[0].id,month:"2025-02"}));
  assert.equal(costs.view("2025-02").history.at(-1).total,1001);
  assert.equal(costs.view("2025-01").history.at(-1).total,0);
});

test("upgrade the original shared accounts once and preserve manual confirmation", async t => {
  const {default: Database} = await import("better-sqlite3");
  const {Costs} = await import("../dist/costs.js");
  const db = new Database(":memory:");
  t.after(()=>db.close());
  db.exec(`CREATE TABLE cost_versions(id INTEGER, month TEXT, account TEXT, owner TEXT, service TEXT, estimate INTEGER,
    removed INTEGER DEFAULT 0, PRIMARY KEY(id,month));
    INSERT INTO cost_versions VALUES
      (9,'2026-12','Иван','Иван','ChatGPT Plus',NULL,0),
      (15,'2026-12','Luden Design','Никита','ElevenLabs',NULL,0),
      (16,'2026-12','Luden Labs','Никита','ChatGPT Pro',NULL,0);`);
  const costs = new Costs(db);
  assert.deepEqual(costs.view("2026-12").rows.filter(r=>r.account!=="Luden Labs" || r.service==="ChatGPT Pro").map(r=>[r.account,r.pending,r.service,r.estimate]), [["Иван",0,"ChatGPT Pro",10000],["Luden Design",1,"ElevenLabs",null]]);
  costs.update(form({month:"2026-12", id:15, account:"Luden Design",owner:"Никита",service:"ElevenLabs",estimate:""}));
  assert.equal(new Costs(db).view("2026-12").rows.find(r=>r.id===15).pending,0);
});

test("ChatGPT estimates migrate once without overwriting manual prices or invoices", async t => {
  const {default: Database} = await import("better-sqlite3");
  const {Costs} = await import("../dist/costs.js");
  const db = new Database(":memory:");
  t.after(()=>db.close());
  new Costs(db);
  db.exec(`DROP TABLE cost_migrations;
    UPDATE cost_versions SET estimate=NULL WHERE service='ChatGPT Plus';
    UPDATE cost_versions SET estimate=9000 WHERE account='Luden Design' AND service='ChatGPT Pro';
    INSERT INTO cost_actuals SELECT id,month,8000 FROM cost_versions WHERE service='ChatGPT Plus';`);
  const rows = new Costs(db).view("2026-12").rows;
  const plus = rows.find(r=>r.service==="ChatGPT Plus");
  assert.equal(plus.estimate,10000);
  assert.equal(plus.actual,8000);
  assert.equal(rows.find(r=>r.account==="Luden Design" && r.service==="ChatGPT Pro").estimate,9000);
  db.exec("UPDATE cost_versions SET estimate=NULL WHERE service='ChatGPT Plus'");
  assert.equal(new Costs(db).view("2026-12").rows.find(r=>r.id===plus.id).estimate,null);
});

test("organization API totals are monthly and included only once after restart", async t => {
  const {costView} = await import("../dist/cost-view.js");
  const dir = mkdtempSync(join(tmpdir(),"apis-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,"db");
  const costs = open(path);
  const month = "2026-12";
  const apiRows = costs.view(month).rows.filter(r=>r.account==="Luden Labs");
  for (const {id,account,service,owner} of apiRows) {
    costs.update(form({month,id,account,service,owner,estimate:"",actual:service==="OpenAI API"?"12.50":"5.75"}));
  }
  const restored = open(path);
  const view = restored.view(month);
  assert.equal(view.history.at(-1).total,51825);
  assert.deepEqual(view.apiHistory.at(-1),{month,openai:1250,gemini:575});
  assert.equal(restored.view("2027-01").history.at(-1).total,50000);
  assert.equal(view.rows.filter(r=>r.account==="Luden Labs").length,2);
  assert.deepEqual(view.rows.filter(r=>r.account==="Luden Labs").map(r=>r.owner),["Никита","Никита"]);
  const html = costView(view,"test",v=>v);
  assert.match(html,/18,25/);
  assert.equal(html.match(/class="cost-entry"/g).length,16);
  assert.doesNotMatch(html,/возможный дубль/);
  for (const [account,service] of [["Филипп","OpenAI API"],["Никита","Google AI Studio (Gemini)"],["Никита","Gemini API"]]) {
    assert.throws(()=>restored.update(form({month,account,service,actual:"1"})),/уже входит/);
  }
  assert.equal(restored.view(month).history.at(-1).total,51825);
});

test("shared billing keeps organization figures, falls back to employee invoices and survives restart", async t => {
  const {default: Database} = await import("better-sqlite3");
  const {Costs} = await import("../dist/costs.js");
  const db = new Database(":memory:");
  t.after(()=>db.close());
  new Costs(db);
  db.exec(`DELETE FROM cost_migrations WHERE name='shared-api-billing';
    UPDATE cost_versions SET owner='' WHERE account='Luden Labs';
    INSERT INTO cost_versions(id,month,account,owner,service,estimate) VALUES
      (30,'2026-12','Филипп','Филипп','OpenAI API',2000),
      (31,'2026-12','Никита','Никита','Google AI Studio (Gemini)',3000);
    INSERT INTO cost_actuals VALUES (30,'2026-12',800),(31,'2026-12',400),(30,'2027-01',250);
    INSERT INTO cost_actuals SELECT id,month,0 FROM cost_versions WHERE account='Luden Labs' AND service='OpenAI API';`);
  for(let i=0;i<2;i++){
    const costs = new Costs(db);
    const december = costs.view("2026-12");
    assert.equal(december.rows.length,16);
    assert.equal(december.history.at(-1).total,50400);
    assert.deepEqual(december.rows.filter(r=>r.account==="Luden Labs").map(r=>[r.owner,r.actual]),[["Никита",0],["Никита",400]]);
    assert.equal(costs.view("2027-01").history.at(-1).total,53250);
  }
});

test("API backfill is atomic, preserves zero, and never overrides a previous report", () => {
  const costs = open();
  const month = "2026-12";
  const save = fields => costs.update(new URLSearchParams({action:"api-history",month,...fields}));
  const data = {"2026-07:OpenAI API":"0","2026-09:Gemini API":"3.25","2026-12:OpenAI API":"10"};
  save(data);
  save(data);
  assert.throws(()=>save({"2026-08:Gemini API":"4","2026-12:OpenAI API":"11"}));
  const view = costs.view(month);
  assert.deepEqual(view.apiHistory.map(r=>[r.openai,r.gemini]),[[0,null],[null,null],[null,325],[null,null],[null,null],[1000,null]]);
  assert.equal(view.history.at(-1).total,51000);
  assert.equal(costs.view("2026-06").rows.length,0);
  assert.equal(costs.view("2027-01").history.at(-1).total,50000);
});

test("Gemini ILS persists as agorot and replaces only that month's USD estimate", async t => {
  const {default: Database} = await import("better-sqlite3");
  const {Costs} = await import("../dist/costs.js");
  const {costView} = await import("../dist/cost-view.js");
  const db = new Database(":memory:");
  t.after(()=>db.close());
  const costs = new Costs(db);
  const month = "2026-12";
  const gemini = costs.view(month).rows.find(r=>r.service==="Gemini API");
  const edit = fields => costs.update(form({month,id:gemini.id,account:gemini.account,owner:gemini.owner,
    service:gemini.service,estimate:"10",...fields}));
  edit({});
  const data = {"2026-07:Gemini ILS":"0","2026-12:Gemini ILS":"24,37","2026-12:OpenAI API":"12.50"};
  const save = fields => costs.update(new URLSearchParams({action:"api-history",month,...fields}));
  save(data);
  save(data);
  assert.equal(db.prepare("SELECT actual FROM cost_gemini_ils WHERE month=?").pluck().get(month),2437);

  const restored = new Costs(db);
  const view = restored.view(month);
  assert.deepEqual(view.apiHistory[0],{month:"2026-07",openai:null,gemini:null,geminiIls:0});
  assert.deepEqual(view.apiHistory.at(-1),{month,openai:1250,gemini:null,geminiIls:2437});
  assert.deepEqual(view.history.at(-1),{month,total:51250,known:7,count:16,geminiIls:2437});
  assert.equal(view.rows.find(r=>r.id===gemini.id).estimate,1000);
  assert.equal(restored.view("2027-01").history.at(-1).total,51000);
  const html = costView(view,"test",v=>v);
  assert.match(html,/name="2026-12:Gemini ILS"[^>]*disabled value="24\.37"/);
  assert.match(html,/name="actualIls"[^>]*value="24\.37"/);
  assert.match(html,/Итого за месяц<\/span><strong>512,50\s*\$ · 24,37\s*₪/);
  const early = costView(restored.view("2026-07"),"test",v=>v);
  assert.match(early,/Итого за месяц<\/span><strong>0,00\s*₪/);
  assert.doesNotMatch(early,/0,00\s*\$/);
  assert.match(early,/Неполный итог/);
  const current = costView(restored.view(),"test",v=>v);
  assert.match(current,/Месяц ещё открыт/);
  assert.match(current,/Месяц открыт/);
});

test("Gemini ILS rejects conflicts atomically and supports corrections in the monthly row", () => {
  const costs = open();
  const month = "2026-12";
  const save = fields => costs.update(new URLSearchParams({action:"api-history",month,...fields}));
  assert.throws(()=>save({"2026-07:Gemini ILS":"1.23","2026-12:Gemini API":"0","2026-12:Gemini ILS":"10"}),/USD/);
  assert.equal(costs.view(month).apiHistory[0].geminiIls,undefined);
  assert.equal(costs.view(month).apiHistory.at(-1).gemini,null);
  assert.throws(()=>save({"2026-12:Gemini ILS":"1.001"}),/агоры/);
  save({"2026-12:Gemini ILS":"10"});
  assert.throws(()=>save({"2026-12:Gemini API":"0"}),/ILS/);
  assert.throws(()=>save({"2026-12:Gemini ILS":"11"}),/Исправьте/);

  const row = costs.view(month).rows.find(r=>r.service==="Gemini API");
  const edit = fields => costs.update(form({month,id:row.id,account:row.account,owner:row.owner,
    service:row.service,estimate:"",...fields}));
  assert.throws(()=>edit({actual:"0"}),/ILS/);
  assert.throws(()=>edit({action:"remove"}),/фактические расходы/);
  assert.throws(()=>edit({service:"New Gemini"}),/ILS/);
  edit({actualIls:"0"});
  assert.equal(costs.view(month).apiHistory.at(-1).geminiIls,0);
  assert.equal(costs.view(month).apiHistory.at(-1).gemini,null);
});
