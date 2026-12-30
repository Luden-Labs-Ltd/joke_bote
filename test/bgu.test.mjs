import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Invoices } from "../dist/invoices.js";
import { BguDigest, bguConfig } from "../dist/bgu.js";
import { readBgu } from "../dist/bgu-plane.js";

const member = {id:"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", name:"kirsvano"};
const task = {id:"one", number:1, name:"Test item", due:"2026-12-30", group:"started", state:"Todo", assignees:[member.id]};
const at = hour => new Date(`2026-12-30T${hour}:00:00+03:00`);
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "bgu-"));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const path = join(dir,"state.sqlite");
  const sent = [];
  const data = {members:[member,{id:"qa",name:"Robot"}],tasks:[task]};
  const options = {
    ...bguConfig(JSON.stringify({[member.id]:member.name}),"123"),
    recipient: () => ({chat:"123", name:"Test"}),
    read: async () => data,
    send: async (chat,text) => sent.push({chat,text}),
  };
  return {sent,data,options,path,open:()=>new BguDigest(path,options)};
}

test("Minsk weekdays only, overlapping runs and restart, no follow-up for review, private evening summary", async t => {
  const {open,sent,data,options} = fixture(t);
  const bot = open();
  let reads=0;
  options.read=async()=>{reads++;return data};
  await bot.tick(new Date("2027-01-02T07:00Z"));
  await bot.tick(at("09"));
  assert.equal(reads,0);
  await Promise.all([bot.tick(at(10)),bot.tick(at(10)),open().tick(at(10))]);
  await open().tick(at(10));
  assert.equal(sent.length,1);
  data.tasks=[{...task,state:"In Review"}];
  await open().tick(at(14));
  assert.equal(sent.length,1);
  await open().tick(at(18));
  await open().tick(at(18));
  assert.equal(sent.length,2);
  assert.match(sent[1].text,/сводка/i);
  assert.deepEqual(sent.map(x=>x.chat),["123","123"]);
});

test("Plane failure retries, completion after reminder sent once", async t => {
  const {open,options,data,sent} = fixture(t);
  options.read=async()=>{throw Error("offline")};
  await assert.rejects(open().tick(at(10)));
  options.read=async()=>data;
  await open().tick(at(10));
  data.tasks=[{...task,group:"completed"}];
  await open().tick(at(14));
  await open().tick(at(18));
  assert.equal(sent.length,3);
  assert.match(sent[1].text,/закрыты/);
  assert.match(sent[2].text,/сводка/i);
});

test("unknown, changed or unavailable identity cannot receive tasks or summary", async t => {
  const {open,options,data,sent,path} = fixture(t);
  assert.throws(()=>bguConfig("{}","-1"));
  assert.throws(()=>bguConfig(JSON.stringify({[member.id]:member.name}),"-123"));
  const inv = new Invoices(path,{},assert.fail);
  await inv.update(new URLSearchParams({action:"person",existing:"1",name:"Test",login:member.name,active:"1",chat:"123"}),"2026-12");
  options.recipient=login=>inv.privateRecipient(login);
  await open().tick(at(10));
  inv.recordChat("123","start");
  data.members=[{id:"new",name:member.name},{...member,name:"other"}];
  await open().tick(at(14));
  data.members=[member];
  inv.recordChat("123","forbidden");
  await open().tick(at(18));
  assert.deepEqual(sent,[]);
});

test("failed Telegram send is isolated and never blindly repeated", async t => {
  const {open,options,sent} = fixture(t);
  let attempts=0;
  options.send=async(chat,text)=>{if(++attempts===1)throw Error();sent.push(text)};
  await open().tick(at(18));
  await open().tick(at(18));
  assert.equal(attempts,2);
  assert.match(sent[0],/сводка/i);
});

test("Plane only reads BGU, follows pagination, ignores archived and undated, fails closed on missing state",async()=>{
  const issue={id:"x",name:"Sample",state:"s",sequence_id:2,assignees:[],target_date:task.due};
  const request=async(url,opts)=>{
    assert.match(url,/projects\/4fc30268-8949-42aa-89f9-3be8638688ac\//);
    assert.equal(opts.redirect,"error");
    assert.equal(opts.method,undefined);
    if(url.endsWith("members/"))return Response.json([{id:"a",display_name:"A"}]);
    if(url.endsWith("states/"))return Response.json([{id:"s",group:"started",name:"In Review"}]);
    if(url.endsWith("?cursor=next"))return Response.json([issue]);
    return Response.json({results:[{...issue,target_date:null},{...issue,archived_at:"yes"}],next_page_results:true,next_cursor:"next"});
  };
  const result=await readBgu("fake",request);
  assert.equal(result.tasks.length,1);
  assert.equal(result.tasks[0].state,"In Review");
  issue.state="unknown";
  await assert.rejects(readBgu("fake",request));
});
