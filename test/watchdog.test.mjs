import test from "node:test";
import assert from "node:assert/strict";
import { check } from "../watchdog/check.mjs";
const bucket = Date.UTC(2026,11,29,6);
const chat = -5208703827;
function setup(states, time = bucket) {
  let probes = 0;
  const messages = [];
  const run = () => check({now:time+600000, token:"fake", sleep:async()=>{}, request:async(url, options)=>{
    if (url.startsWith("http://jokebote.railway.internal:3000/")) {
      assert.equal(options.body,undefined);
      const state=states[probes++];
      if (!state) throw Error("down");
      return Response.json({bucket:time,state,...(typeof state==="object"?state:{})});
    }
    const data = JSON.parse(options.body);
    assert.equal(data.chat_id, chat);
    if (url.endsWith("/getChat")) return Response.json({ok:true,result:{id:chat,title:"SENTRY"}});
    assert.ok(url.endsWith("/sendMessage"));
    messages.push(data.text);
    return Response.json({ok:true,result:{chat:{id:chat},text:data.text}});
  }});
  return {run,messages};
}
test("watchdog stays quiet on verified, already alerted and transient failures",async()=>{
  for(const states of [["ok"],["reported"],[null,"pending","ok"]]){
    const x=setup(states);
    assert.equal(await x.run(),states.at(-1));
    assert.equal(x.messages.length,0);
  }
});
test("independent warning on outage, stale state or missing audit",async()=>{
  for(const state of [null,"initial","failed","pending",{bucket:bucket-86400000,state:"ok"}]){
    const x=setup([state,state,state]);
    assert.equal(await x.run(),"alerted");
    assert.equal(x.messages.length,1);
    assert.match(x.messages[0],/29.12.2026/);
  }
});
test("commissioning verifies destination without publishing",async()=>{
  const x=setup(["initial"],bucket-86400000);
  assert.equal(await x.run(),"commissioned");
  assert.equal(x.messages.length,0);
});
