import { sign } from "node:crypto";
import { Costs } from "../dist/costs.js";
import { startCosts } from "./server-costs.mjs";
import { renderLive } from "./live-costs.mjs";
import { openaiCosts } from "./openai-costs.mjs";
import { geminiCosts } from "./gemini-costs.mjs";

const encode = obj => Buffer.from(JSON.stringify(obj)).toString("base64url");

async function googleToken({email, privateKey, keyId}) {
  const aud = "https://oauth2.googleapis.com/token";
  const now = Math.floor(Date.now()/1000);
  const unsigned = encode({alg:"RS256",typ:"JWT",kid:keyId})+"."+encode({
    iss:email,scope:"https://www.googleapis.com/auth/bigquery",aud,iat:now,exp:now+600,
  });
  const assertion = unsigned+"."+sign("RSA-SHA256",Buffer.from(unsigned),privateKey).toString("base64url");
  const response = await fetch(aud,{method:"POST",body:new URLSearchParams({
    grant_type:"urn:ietf:params:oauth:grant-type:jwt-bearer",assertion,
  }),redirect:"error",signal:AbortSignal.timeout(15000)});
  if (!response.ok) throw Error("Billing authentication failed");
  return (await response.json()).access_token;
}

// Railway CLI 5.91.2 workspace usage rates. Only the forecast depends on rates.
const rates = {CPU_USAGE:20/43200,MEMORY_USAGE_GB:10/43200,NETWORK_TX_GB:0.05,
  DISK_USAGE_GB:0.15/43200,BACKUP_USAGE_GB:0.15/43200};

function price(rows, field) {
  if (!Array.isArray(rows) || !rows.length) throw Error("Missing Railway usage");
  return rows.reduce((total,row)=>{
    if (!Object.hasOwn(rates,row.measurement) || !Number.isFinite(row[field]) || row[field]<0) throw Error("Invalid metric");
    return total+rates[row.measurement]*row[field];
  },0);
}

export async function workspaceUsage({workspaceId,token},request=fetch) {
  async function query(document, variables) {
    const response=await request("https://backboard.railway.com/graphql/v2", {
      method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
      body:JSON.stringify({query:document,variables:{id:workspaceId,...variables}}),
      redirect:"error",signal:AbortSignal.timeout(20000),
    });
    if (!response.ok) throw Error("Railway unavailable");
    const result=await response.json();
    if (!result.data || result.errors?.length) throw Error("Incomplete Railway data");
    return result.data;
  }
  const {workspace}=await query(`query($id:String!){workspace(workspaceId:$id){id customer{currentUsage billingPeriod{start end}}}}`);
  const {currentUsage,billingPeriod:{start,end}}=workspace.customer;
  if (workspace.id!==workspaceId || !Number.isFinite(currentUsage) || currentUsage<0 ||
    !(Date.parse(start)<=Date.now() && Date.now()<Date.parse(end))) throw Error("Invalid Railway period");
  const {usage,estimatedUsage}=await query(`query($id:String!,$start:DateTime!,$end:DateTime!,$metrics:[MetricMeasurement!]!){
    usage(workspaceId:$id,measurements:$metrics,groupBy:[PROJECT_ID],startDate:$start,endDate:$end,includeDeleted:true){measurement value}
    estimatedUsage(workspaceId:$id,measurements:$metrics,includeDeleted:true){measurement estimatedValue}
  }`,{start,end,metrics:Object.keys(rates)});
  const estimate=price(estimatedUsage,"estimatedValue")+Math.max(0,currentUsage-price(usage,"value"));
  return {start,end,current:Math.round(currentUsage*100),estimate:Math.round(estimate*100)};
}

export function seedHistory(db,history) {
  const costs=new Costs(db);
  db.transaction(()=>{
    const tag="initial-api-history";
    if (db.prepare("SELECT 1 FROM cost_migrations WHERE name=?").get(tag)) return;
    const month=history.at(-1).month;
    const periods=costs.view(month).apiHistory;
    if (history.length!==6 || history.some((row,i)=>row.month!==periods[i]?.month)) throw Error("Invalid history");
    const form=new URLSearchParams({action:"api-history",month});
    for (const row of history) {
      for (const [field,value] of [["OpenAI API",row.openai],["Gemini ILS",row.geminiIls]]) {
        if (!Number.isSafeInteger(value) || value<0) throw Error("Invalid cost");
        form.set(row.month+":"+field,(value/100).toFixed(2));
      }
    }
    costs.update(form);
    db.prepare("INSERT INTO cost_migrations(name) VALUES (?)").run(tag);
  }).immediate();
}

export function launchCosts(db, env=process.env) {
  const {history,google,workspaceId}=JSON.parse(env.COSTS_CONFIG);
  const privateKey=Buffer.from(env.COSTS_GOOGLE_KEY_B64,"base64").toString();
  const key=env.COSTS_OPENAI_ADMIN_KEY;
  const token=env.COSTS_RAILWAY_TOKEN;
  if (!key || !token || !privateKey) throw Error("Missing billing credentials");
  seedHistory(db,history);
  const read=startCosts({db,firstMonth:history.at(-1).month,provisional:history.at(-1),collectors:{
    openai:month=>openaiCosts({month,key}),
    gemini:async month=>geminiCosts({month,sources:google.sources,jobProject:google.jobProject,
      token:await googleToken({...google,privateKey})}),
    railway:()=>workspaceUsage({workspaceId,token}),
  }});
  const pending=db.prepare("SELECT month FROM cost_monthly_schedule WHERE complete=0 ORDER BY month DESC LIMIT 1");
  return ()=>{
    const month=pending.get()?.month;
    const notice=month && /^\d{4}-\d{2}$/.test(month)
      ? `<p class="notice">За ${month} итог API ещё не подтверждён. Проверьте наличие данных по всем счетам и ручные правки.</p>` : "";
    return notice+renderLive(read());
  };
}
