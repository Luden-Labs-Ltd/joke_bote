import test from "node:test";
import assert from "node:assert/strict";
import { Telegraf, Telegram } from "telegraf";
import { Invoices } from "../dist/invoices.js";
import { PlaneInvoices, readPdf } from "../dist/invoice-plane.js";
import { registerInvoiceUploads, periods } from "../dist/invoice-telegram.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pdf = Buffer.from("%PDF-1.6\n%%EOF");
const month = "2026-01";
const issue = "10000000-0000-0000-0000-000000000001";
const asset = "20000000-0000-0000-0000-000000000002";
const setup = (inv,active="1") => inv.update(new URLSearchParams({action:"person",existing:"1",name:"Максим",login:"CharricK",subscriptions:"Claude,Codex",chat:"123",active}),month);

test("upload chooses canonical issue, isolates signed storage, confirms after binding",async()=>{
  let host="/uploads/", bound=false, confirmed=false, created=false, existing=true;
  const plane=new PlaneInvoices("secret", async(url,init)=>{
    const path=new URL(url).pathname;
    if(path==="/uploads/"){
      assert.equal(init.redirect,"error");
      assert.equal(init.headers,undefined);
      assert.equal(init.body.get("key"),"key");
      assert.equal(await init.body.get("file").text(),pdf.toString());
      return new Response(null,{status:204});
    }
    assert.equal(init.headers["X-API-Key"],"secret");
    if(path.endsWith("work-items/")){
      if(init.method==="POST"){
        assert.equal(JSON.parse(init.body).name,"Invoice 01.2026");
        created=true;
        return Response.json({id:issue});
      }
      return Response.json(existing?[{id:asset,name:"invoice 14-01-2026"},{id:issue,name:"invoice 01.2026"}]:[]);
    }
    assert.ok(path.includes(issue));
    if(init.method==="POST"){
      assert.deepEqual(JSON.parse(init.body),{name:"a.pdf",type:"application/pdf",size:pdf.length});
      return Response.json({asset_id:asset,upload_data:{url:host,fields:{key:"key"}}});
    }
    if(init.method==="PATCH"){
      assert.ok(bound && path.endsWith(asset+"/"));
      confirmed=true;
      return new Response(null,{status:204});
    }
    return Response.json([{id:asset,is_uploaded:confirmed}]);
  });
  const put=()=>plane.upload(month,"a.pdf",pdf,id=>{assert.equal(id,asset);bound=true});
  assert.equal(await put(),asset);
  assert.equal(created,false);
  existing=false;
  await put();
  assert.ok(created);
  host="https://invalid.example/uploads/";
  await assert.rejects(put(),/Unexpected upload target/);
  await assert.rejects(readPdf(new Response("not a pdf")));
});

test("ownership survives restart, duplicates suppressed, service attribution and manual overrides",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"bot-upload-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const files=[];
  const open=()=>new Invoices(join(dir,"db"),{files:async()=>files,upload:async(m,name,data,bind)=>{
    assert.equal(m,month);
    assert.ok(name.startsWith("2026-01_Максим_Codex_"));
    bind(asset);
    files.push({id:asset,name,login:"shuminskiy23"});
  }},assert.fail);
  const inv=open();
  await setup(inv);
  const upload=(chat="123",service="Codex",data=pdf)=>inv.upload(chat,"CharricK",month,service,"raw.pdf",data);
  await assert.rejects(upload("999"));
  await assert.rejects(upload("123","unknown"));
  await assert.rejects(upload("123","Codex",Buffer.from("%PDF-incomplete")));
  assert.deepEqual(await Promise.all([upload(),upload()]),[true,false]);
  const reopened=open();
  const view=await reopened.view(month);
  assert.equal(view.files[0].login,"CharricK");
  assert.deepEqual(view.people.find(p=>p.login==="CharricK").missing,["Claude"]);
  assert.ok(view.people.find(p=>p.login==="shuminskiy23").missing.length);
  await reopened.update(new URLSearchParams({action:"assign",id:asset,subscription:"Claude"}),month);
  assert.equal((await reopened.view(month)).files[0].subscription,"Claude");
  await setup(inv,"");
  await assert.rejects(upload());
});

test("private PDF keyboard, chat binding, real Telegraf routing and callback replay",async t=>{
  assert.deepEqual(periods("",month),[month,"2025-12"]);
  assert.deepEqual(periods("13.2026"),[]);
  const calls=[], uploads=[];
  const inv=new Invoices(":memory:",{files:async()=>[],upload:async(m,n,b,bind)=>{uploads.push([m,n]);bind(asset)}},assert.fail);
  await setup(inv);
  const bot=new Telegraf("test");
  bot.botInfo={id:1,is_bot:true,username:"test_bot",first_name:"test"};
  registerInvoiceUploads(bot,inv);
  t.mock.method(Telegram.prototype,"callApi",async(method,args)=>{
    calls.push([method,args]);
    if(method==="getFile")return {file_path:"documents/1.pdf"};
    return true;
  });
  t.mock.method(globalThis,"fetch",async()=>new Response(pdf));
  const message=(id,type="private")=>({message_id:4,chat:{type,id},from:{id},caption:"01.2026",document:{file_id:"abc",file_name:"bill.pdf",file_size:pdf.length}});
  await bot.handleUpdate({update_id:1,message:message(123,"group")});
  assert.equal(calls.length,0);
  await bot.handleUpdate({update_id:2,message:message(123)});
  const keys=calls[0][1].reply_markup.inline_keyboard;
  assert.match(keys[1][0].text,/январь.*Codex/);
  const click=id=>bot.handleUpdate({update_id:3,callback_query:{id:"q",from:{id},message:message(id),data:keys[1][0].callback_data}});
  await click(999);
  assert.equal(uploads.length,0);
  await click(123);
  await click(123);
  assert.equal(uploads.length,1);
  assert.equal(uploads[0][0],month);
  assert.match(uploads[0][1],/Codex/);
  assert.ok(calls.some(([,arg])=>arg.text?.includes("загружен в Plane")));
});
