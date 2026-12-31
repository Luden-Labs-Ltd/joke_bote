import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {refreshLive} from "../scripts/live-costs.mjs";

test("updates one isolated Railway block, redacts errors and retains last successful result",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"live-costs-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,"admin.html");
  writeFileSync(file,"<main>Gemini</main>");
  const railway=async()=>({start:"2026-12-17",end:"2027-01-17",current:1203,estimate:9876});
  assert.deepEqual(await refreshLive(dir,{railway}),[]);
  assert.deepEqual(await refreshLive(dir,{railway:async()=>{throw Error("sensitive")}}),["railway"]);
  const html=readFileSync(file,"utf8");
  assert.match(html,/12,03/);
  assert.match(html,/98,76/);
  assert.match(html,/задерживается/);
  assert.match(html,/Gemini/);
  assert.equal(html.match(/Railway/g).length,1);
  assert.doesNotMatch(readFileSync(join(dir,"live.json"),"utf8"),/sensitive/);
});

import {openaiCosts} from "../scripts/openai-costs.mjs";

test("OpenAI collector requests only the current UTC month and rounds after summing pages",async()=>{
  const key="sk-admin-fixture",now=new Date("2026-12-04T00:01Z");
  const request=async(url,opts)=>{
    assert.equal(url.origin+url.pathname,"https://api.openai.com/v1/organization/costs");
    assert.equal(opts.redirect,"error");
    assert.equal(opts.headers.Authorization,"Bearer "+key);
    const start=Number(url.searchParams.get("start_time"));
    assert.equal(start,Date.parse("2026-12-01T00:00Z")/1000);
    assert.equal(Number(url.searchParams.get("end_time")),now.getTime()/1000);
    const page=url.searchParams.get("page");
    return Response.json({data:[{start_time:start+(page?86400:0),results:[{amount:{value:1.004,currency:"usd"}}]}],next_page:page?null:"second"});
  };
  assert.deepEqual(await openaiCosts({key,now,request}),{month:"2026-12",current:201});
  await assert.rejects(openaiCosts({key,now,request:async()=>Response.json({data:[]})}),/Incomplete/);
  await assert.rejects(openaiCosts({key,now,request:async()=>{throw Error(key)}}),/OpenAI costs unavailable/);
  await assert.rejects(openaiCosts({key:"sk-proj-test",now,request}),/admin credential/);
});

test("shows Gemini in ILS separately and never displays a missing export as zero", async () => {
  const {renderLive} = await import("../scripts/live-costs.mjs");
  const missing = renderLive({gemini:{error:true}});
  assert.match(missing,/недоступны/);
  assert.doesNotMatch(missing,/0,00/);
  const html = renderLive({gemini:{at:new Date().toISOString(),data:{month:"2027-01",current:606,accounts:[101,202,303]}}});
  assert.match(html,/6,06/);
  assert.match(html,/№3 · 3,03/);
  assert.match(html,/₪/);
});
