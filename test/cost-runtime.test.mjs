import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {randomBytes,scryptSync} from "node:crypto";
import Database from "better-sqlite3";
import {Costs} from "../dist/costs.js";
import {Invoices} from "../dist/invoices.js";
import {handleAdmin} from "../dist/admin.js";
import {seedHistory,workspaceUsage} from "../scripts/cost-runtime.mjs";

test("history seed runs once, does not change manual amounts or other tables",()=>{
  const db=new Database(":memory:");
  db.exec("CREATE TABLE settings(enabled INTEGER); INSERT INTO settings VALUES (1)");
  const costs=new Costs(db);
  const history=costs.view("2026-12").apiHistory.map(({month},i)=>({month,openai:i+5,geminiIls:50+i}));
  assert.throws(()=>seedHistory(db,history.slice(1)));
  seedHistory(db,history);
  seedHistory(db,history.map(row=>({...row,openai:899})));
  assert.deepEqual(costs.view("2026-12").apiHistory.map(({gemini,...row})=>row),history);
  assert.equal(db.prepare("SELECT enabled FROM settings").get().enabled,1);
  db.close();
});

test("Railway reads only the expected workspace and rejects partial GraphQL results",async()=>{
  const params={token:"fixture",workspaceId:"only"};
  const start=new Date(Date.now()-3600000).toISOString(),end=new Date(Date.now()+3600000).toISOString();
  const workspace={id:"only",customer:{billingPeriod:{start,end},currentUsage:15}};
  const request=async(url,o)=>{
    assert.equal(url,"https://backboard.railway.com/graphql/v2");
    assert.equal(o.redirect,"error");
    const {variables,query}=JSON.parse(o.body);
    assert.equal(variables.id,"only");
    assert.match(query,/^query/);
    return Response.json({data:variables.metrics?{usage:[{measurement:"MEMORY_USAGE_GB",value:43200}],
      estimatedUsage:[{measurement:"MEMORY_USAGE_GB",estimatedValue:86400}]}:{workspace}});
  };
  assert.deepEqual(await workspaceUsage(params,request),{start,end,current:1500,estimate:2500});
  await assert.rejects(workspaceUsage(params,async()=>Response.json({errors:[{}],data:{workspace}})));
  workspace.id="unexpected";
  await assert.rejects(workspaceUsage(params,request));
});

test("live reports are private, current-month only and never cached",async t=>{
  const salt=randomBytes(16);
  const config={email:"a@example.org",passwordHash:salt.toString("hex")+":"+scryptSync("fixture",salt,64).toString("hex"),
    sessionSecret:randomBytes(32).toString("hex"),invoices:new Invoices(":memory:",{},assert.fail),
    liveCosts:()=>"<strong>private test amount</strong>"};
  const server=createServer((req,res)=>void handleAdmin(req,res,{},config));
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>server.close());
  const url="http://127.0.0.1:"+server.address().port+"/admin/";
  assert.equal((await fetch(url+"costs",{redirect:"manual"})).status,303);
  const login=await fetch(url+"login",{method:"POST",redirect:"manual",body:new URLSearchParams({email:config.email,password:"fixture"})});
  const headers={cookie:login.headers.get("set-cookie").split(";")[0]};
  const current=await fetch(url+"costs",{headers});
  assert.equal(current.headers.get("cache-control"),"no-store");
  assert.match(await current.text(),/private test amount/);
  assert.doesNotMatch(await (await fetch(url+"costs?month=2024-01",{headers})).text(),/private test amount/);
});
