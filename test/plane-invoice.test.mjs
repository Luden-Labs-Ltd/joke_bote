import test from "node:test";
import assert from "node:assert/strict";
import {identify,submitInvoice} from "../scripts/plane-invoice.mjs";

const owner="test@example.org";
const text="OpenAI ChatGPT Pro Subscription "+owner+" Invoice number ABCD-0001";
const bytes=Buffer.from(text);
const base={month:"2026-11",service:"Design",owner,bytes,login:"test",extract:b=>b.toString()};
test("strictly match billing identity, product and invoice instead of receipt number",()=>{
  assert.equal(identify(text,"Design",owner),"ABCD-0001");
  assert.equal(identify("SYNTX "+owner+" Номер счета ABC-123 Номер квитанции 123-123","Syntx",owner),"ABC-123");
  assert.throws(()=>identify(text,"OpenAI",owner));
  assert.throws(()=>identify("OpenAI Credits "+owner+" Invoice number XXXX-555","OpenAI",owner));
  assert.throws(()=>identify(text,"ChatGPT","other@example.org"));
  assert.throws(()=>identify(text,"ChatGPT","est@example.org"));
  assert.throws(()=>identify(text.replace("Invoice","Receipt"),"Design",owner));
});
test("dry run, upload verification, retries and matching receipt with different bytes",async()=>{
  const files=[];
  const plane={files:async()=>files,pdf:async()=>bytes,upload:async()=>{files.push({id:"one",login:"test"});return "one"}};
  assert.equal(await submitInvoice({...base,plane}),"ready");
  assert.equal(files.length,0);
  assert.equal(await submitInvoice({...base,plane,apply:true}),"verified");
  assert.equal(await submitInvoice({...base,plane,apply:true}),"duplicate");
  assert.equal(await submitInvoice({...base,plane,apply:true,bytes:Buffer.from("Receipt "+text)}),"duplicate");
  assert.equal(files.length,1);
  await assert.rejects(submitInvoice({...base,plane:{...plane,files:async()=>[]},apply:true}),/Check upload/);
});
