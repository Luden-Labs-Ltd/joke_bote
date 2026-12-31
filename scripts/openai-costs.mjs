const daySeconds = 86400;

export async function openaiCosts({key, month, now = new Date(), request = fetch}) {
  if (!key || !/^sk-admin-[A-Za-z0-9_-]+$/.test(key)) throw Error("Missing OpenAI admin credential");
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw Error("Invalid OpenAI billing date");
  const currentMonth = now.toISOString().slice(0, 7);
  if (month === undefined) month = currentMonth;
  if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month > currentMonth) {
    throw Error("Invalid OpenAI billing month");
  }
  const first = new Date(`${month}-01T00:00:00Z`);
  const start = first.getTime() / 1000;
  first.setUTCMonth(first.getUTCMonth() + 1);
  const closed = month < currentMonth;
  const end = closed ? first.getTime() / 1000 : Math.floor(now.getTime()/1000);
  if (end <= start) throw Error("Empty reporting period");
  const url = new URL("https://api.openai.com/v1/organization/costs");
  url.search = new URLSearchParams({start_time:String(start),end_time:String(end),bucket_width:"1d",limit:"31"}).toString();
  let total=0, count=0;
  const seen = new Set();
  for (let page=0;page<8;page++) {
    const response=await request(url,{headers:{Authorization:"Bearer "+key},redirect:"error",signal:AbortSignal.timeout(20000)})
      .catch(()=>{throw Error("OpenAI costs unavailable")});
    if (!response.ok) throw Error("OpenAI costs unavailable");
    const body=await response.json().catch(()=>{throw Error("Invalid OpenAI report")});
    if (!Array.isArray(body?.data)) throw Error("Invalid OpenAI report");
    for (const bucket of body.data) {
      const bucketStart = bucket?.start_time;
      if (!Number.isSafeInteger(bucketStart) || bucketStart < start || bucketStart >= end ||
          (bucketStart - start) % daySeconds !== 0 || seen.has(bucketStart) || !Array.isArray(bucket.results) ||
          (closed && bucket.end_time !== undefined && bucket.end_time !== bucketStart + daySeconds)) {
        throw Error("Invalid cost bucket");
      }
      seen.add(bucketStart);
      for (const result of bucket.results) {
        const amount = result?.amount;
        if (typeof amount?.currency !== "string" || amount.currency.toLowerCase() !== "usd" ||
            !Number.isFinite(amount.value)) throw Error("Invalid OpenAI amount");
        total+=amount.value;
        count++;
      }
    }
    if (!body.next_page) {
      if (body.has_more || !count || (closed && seen.size !== (end - start) / daySeconds)) {
        throw Error("Incomplete OpenAI report");
      }
      const current = Math.round(total * 100);
      if (!Number.isSafeInteger(current)) throw Error("Invalid OpenAI total");
      return {month,current};
    }
    if(typeof body.next_page!=="string") throw Error("Invalid page");
    url.searchParams.set("page",body.next_page);
  }
  throw Error("Incomplete OpenAI report");
}
