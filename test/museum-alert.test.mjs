import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { SentryAlerts } from '../dist/sentry-alerts.js';
import { alertView } from '../dist/alert-view.js';

test('only signed Museum PROD can deliver security events, once per ID', async t=>{
  const q = new SentryAlerts(':memory:', 'fixture', new Set([-1]));
  t.after(()=>q.close());
  process.env.TRAFFIC_SIGNING_ROOT='fixture';
  process.env.TRAFFIC_ORIGINS=JSON.stringify({prod:['museum','museum-api','production'],qa:['museum','museum-api','qa']});
  const now = Date.now();
  function send(origin,kind,id,when=now) {
    const message = `LLAdmin1 11111111-1111-4111-8111-11111111111${id} ${now} ${kind} aaaaaaaa bbbbbbbbbbbb 23`;
    const body=Buffer.from(JSON.stringify({origin,time:when,message}));
    const key=createHmac('sha256','fixture').update('traffic-v1/'+origin).digest('hex');
    const signature=createHmac('sha256',key).update(body).digest('hex');
    assert.equal(q.receiveTraffic({},body,when),401);
    return q.receiveTraffic({'x-traffic-signature':signature},body,when);
  }
  assert.equal(send('qa','all',1),403);
  assert.equal(send('prod','fake',1),400);
  for (const [i,kind] of ['login','all','success','error','all'].entries()) {
    assert.equal(send('prod',kind,i),202);
    assert.equal(send('prod',kind,i,now+1),202);
  }
  const sent=[];
  await q.flush(async (_,text)=>sent.push(alertView(text).text),now+2);
  assert.equal(sent.length,5);
  assert.match(sent[0],/нового IP/);
  assert.ok(sent.slice(1).every(x=>x.includes('Excel') && x.includes('строк 23')));
});

test('journal keeps all logins but only alerts on unseen addresses after restart',async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {museumAlert}=await import('../dist/museum-alert.js');
  const dir=mkdtempSync(join(tmpdir(),'museum-audit-'));
  const open=()=>new SentryAlerts(join(dir,'events.sqlite'),'test',new Set([-1]));
  let q=open();
  t.after(()=>{q.close();rmSync(dir,{recursive:true,force:true})});
  const now=Date.now(),sent=[];
  for(const [i,network] of ['aaaaaaaaaaaa','aaaaaaaaaaaa','bbbbbbbbbbbb'].entries()){
    const time=now+i*3600000;
    const alert=museumAlert(`LLAdmin1 11111111-1111-4111-8111-11111111111${i} ${time} login 12345678 ${network} 0`,time);
    q.enqueue(alert,time);
    await q.flush(async(_,text)=>sent.push(text),time);
    q.close();q=open();
  }
  assert.equal(sent.length,2);
  assert.equal(q.db.prepare("SELECT count(*) AS n FROM deliveries").get().n,3);
});
