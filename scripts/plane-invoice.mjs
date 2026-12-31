import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { maxPdf } from "../dist/invoice-plane.js";

const vendors = {
  OpenAI: /OpenAI/i, ChatGPT: /OpenAI/i, Design: /OpenAI/i,
  Gemini: /Google (?:Cloud|Commerce|Ireland|Asia|LLC|Israel)|Google Payments/i,
  Railway: /Railway Corporation|billing@railway/i,
  Syntx: /syntx/i,
};
const labels = {OpenAI:"OpenAI_API",ChatGPT:"ChatGPT_Pro",Design:"Luden_Design_ChatGPT_Pro",
  Gemini:"Gemini_API",Railway:"Railway",Syntx:"Syntx"};
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

export function pdfText(bytes) {
  if (bytes.length > maxPdf || bytes.subarray(0,5).toString() !== "%PDF-" ||
      !bytes.subarray(-2048).includes("%%EOF")) throw Error("Expected a complete PDF");
  return execFileSync("pdftotext",["-layout","-","-"],{
    input:bytes, encoding:"utf8", timeout:10000, maxBuffer:2000000, stdio:["pipe","pipe","ignore"],
  }).normalize("NFKC");
}

function invoiceId(text) {
  return text.match(/(?:invoice\s*(?:number|no\.?|#)|номер\s+сч[её]та|מספר חשבונית)\s*[:#№]?\s*([a-z0-9][a-z0-9/-]{4,})/i)?.[1]?.toUpperCase();
}

export function identify(text, service, owner) {
  if (!Object.hasOwn(vendors,service) || !vendors[service].test(text)) throw Error("Check invoice vendor");
  if (!owner || !text.toLowerCase().split(/[^a-z0-9@.+_-]+/).includes(owner.toLowerCase())) throw Error("Check billing identity");
  const subscription = /ChatGPT\s+Pro\s+Subscription/i.test(text);
  if (["ChatGPT","Design"].includes(service) && !subscription) throw Error("Check ChatGPT plan");
  if (service === "OpenAI" && (subscription || !/OpenAI API|API (?:usage|credits|services)|platform\.openai\.com/i.test(text))) {
    throw Error("Cannot attribute charges to the API");
  }
  const number = invoiceId(text);
  if (!number) throw Error("Missing invoice number");
  return number;
}

// The caller checks the source account and service period in the provider's UI.
export async function submitInvoice({plane, month, service, owner, bytes, login, apply=false, extract=pdfText}) {
  const number = identify(extract(bytes),service,owner);
  const digest = sha(bytes);
  const files = await plane.files(month);
  for (const file of files) {
    const existing = await plane.pdf(file);
    if (sha(existing) === digest) return "duplicate";
    const body = extract(existing);
    if (vendors[service].test(body) && invoiceId(body) === number) return "duplicate";
    if (file.login === login && !body.trim()) throw Error("Review unreadable existing attachment");
  }
  if (!apply) return "ready";
  const name = [month,"Nick",labels[service],digest.slice(0,10)].join("_")+".pdf";
  const id = await plane.upload(month,name,bytes,()=>{});
  const saved = (await plane.files(month)).find(row=>row.id===id);
  if (!saved || saved.login!==login || sha(await plane.pdf(saved))!==digest) throw Error("Check upload in Plane before retry");
  return "verified";
}
