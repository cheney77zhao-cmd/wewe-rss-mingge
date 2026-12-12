
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = process.env.WEEKLY_TEST_CORE_ROOT || path.join(__dirname, '../weekly');
const core = require(path.join(root,'weekly-core.cjs'));
const verify = require(path.join(root,'verify-pages.cjs'));
const exporter = require(path.join(root,'export-worker.cjs'));
const cheerio = require('/app/node_modules/cheerio');

const directory = fs.mkdtempSync(path.join(os.tmpdir(),'weekly-fixture-'));
const periodEnv = {WEEKLY_SLUG:'20260301-20260302',WEEKLY_START:'2026-03-01T00:00:00+08:00',WEEKLY_END_EXCLUSIVE:'2026-03-03T00:00:00+08:00'};
const publisher='MP_WXS_123';
const noWait=async()=>{};
const scope = name => ({...core.scopedPeriod(periodEnv),root:path.join(directory,name)});
const row = (number,p=scope('unused'))=>({
  id:'WR'+String(number).padStart(30,'0'),mpId:publisher,
  title:'Fixture '+number,publishTime:p.from+number,picUrl:'https://example.invalid/'+number,
});
const url = article => 'https://mp.weixin.qq.com/s?__biz=MTIz&mid='+article.publishTime+'&idx=1&sn=placeholder';
const body = article => ({url:url(article),html:'<meta property="og:title" content="'+article.title+
  '"><section id="js_content"><p>'+('verified fixture content '.repeat(5))+'</p><script>ignored</script></section>'});

function fakeDb(initial) {
  const rows=new Map(initial.map(a=>[a.id,a]));
  const executed=[];
  const applies=(r,where)=>Object.entries(where||{}).every(([key,value])=>typeof value==='object' ?
    (!value.in||value.in.includes(r[key]))&&(value.gte===undefined||r[key]>=value.gte)&&(value.lt===undefined||r[key]<value.lt):
    r[key]===value);
  const db={
    article:{
      findUnique:async({where})=>rows.get(where.id),
      findMany:async({where,take})=>[...rows.values()].filter(r=>applies(r,where)).slice(0,take),
      count:async({where})=>[...rows.values()].filter(r=>applies(r,where)).length,
      create:async({data})=>{
        assert.deepEqual(Object.keys(data).sort(),['id','mpId','picUrl','publishTime','title']);
        rows.set(data.id,data);
        return data;
      },
    },
    account:{findMany:async()=>[{id:'fixture',token:'test-only'}]},
    feed:{findMany:async()=>[{id:publisher,mpName:'Fixture publisher'}]},
    $transaction: fn=>fn(db),
    $executeRawUnsafe:async(...args)=>{executed.push(args);return 1;},
  };
  return {db,executed,rows};
}

async function init(name,n) {
  const p=scope(name);
  const entries=Array.from({length:n},(_,i)=>row(i+1,p));
  const {db,executed}=fakeDb(entries);
  const check=await verify.run(db,p,async()=>[],noWait);
  assert.equal(check.status,'completed');
  return {p,entries,db,executed};
}
const records = p=>core.readJson(path.join(p.root,'index.json'));
const digest = p=>core.sha(fs.readFileSync(path.join(p.root,'index.json')));

async function main(){
  const sample=scope('identity');
  const existing=row(1,sample), original=row(2,sample), alias={...existing,id:'WR'+'z'.repeat(30)};
  const lib=fakeDb([existing]);
  const list=[{...existing,originalUrl:url(existing)},{...original,originalUrl:url(original)},
    {...alias,originalUrl:url(alias)+'&scene=2'}];
  const verified=await verify.run(lib.db,sample,async()=>list,noWait);
  assert.equal(verified.status,'completed');
  assert.equal(lib.rows.size,2);
  assert.equal(lib.executed.filter(args=>args[5]?.includes('mp.weixin.qq.com/')).length,2);
  const stored=lib.executed.filter(args=>args[0].startsWith('INSERT INTO article_original_links'));
  assert(stored.every(args=>args[1]!==alias.id));
  assert(stored.every(args=>args[0].includes('article_original_links.url IS NULL')));

  const p=scope('verify-protected');
  let checks=0;
  const protect=await verify.run(lib.db,p,async()=>{checks++;throw new core.ReadFailure('VERIFICATION_REQUIRED',true);},noWait);
  assert.equal(checks,1);
  assert.equal(protect.status,'paused');
  await assert.rejects(exporter.run(lib.db,p,{wait:noWait,cheerio}), e=>e.code==='VERIFICATION_NOT_COMPLETE');

  const ordinary=await init('completed-with-errors',3);
  const run=await exporter.run(ordinary.db,ordinary.p,{read:async a=>{
    if(a.id===ordinary.entries[1].id)throw new core.ReadFailure('MISSING_ORIGINAL_URL');
    return body(a);
  },wait:noWait,cheerio});
  assert.equal(run.status,'completed_with_errors');
  assert.equal(run.saved,2);
  assert.equal(run.failed,1);
  assert.equal(records(ordinary.p)[1].status,'failed');
  assert.equal(ordinary.executed.filter(args=>args[6]==='weread').length,2);
  assert(core.verifySaved(ordinary.p.root,records(ordinary.p)[0]));
  await assert.rejects(exporter.run(ordinary.db,ordinary.p,{read:async()=>assert.fail('replayed completed archive'),
    wait:noWait,cheerio,resume:digest(ordinary.p)}),e=>e.code==='ARCHIVE_ALREADY_FINISHED');

  const failure=await init('six',15);
  let calls=0;
  const cap=await exporter.run(failure.db,failure.p,{read:async()=>{calls++;throw new core.ReadFailure('MISSING_ORIGINAL_URL');},wait:noWait,cheerio});
  assert.equal(cap.status,'paused');
  assert.equal(cap.notAttempted,9);
  assert.equal(cap.failed,6);
  assert.equal(cap.cumulativeFailures,6);
  assert.equal(calls,6);
  const stopHash=digest(failure.p);
  const noApproval=await exporter.run(failure.db,failure.p,{read:async()=>assert.fail('resumed without confirmation'),
    wait:noWait,cheerio,resume:stopHash});
  assert.equal(noApproval.cumulativeFailures,6);
  assert.equal(noApproval.failuresSinceConfirmation,6);
  assert.equal(digest(failure.p),stopHash);
  await assert.rejects(exporter.run(failure.db,failure.p,{resume:stopHash,confirmationReason:'unspecified',cheerio}),
    e=>e.code==='FAILURE_CONFIRMATION_INELIGIBLE');
  const called=[];
  const secondCap=await exporter.run(failure.db,failure.p,{resume:stopHash,confirmationReason:'verified-readable',
    wait:noWait,cheerio,read:async article=>{
      called.push(article.id);
      if (called.length===1) return body(article);
      throw new core.ReadFailure('MISSING_ORIGINAL_URL');
    }});
  assert.deepEqual(called,failure.entries.slice(6,13).map(a=>a.id));
  assert.equal(secondCap.cumulativeFailures,12);
  assert.equal(secondCap.failuresSinceConfirmation,6);
  assert.equal(secondCap.saved,1);
  assert.equal(secondCap.notAttempted,2);
  assert.equal(secondCap.reason,'FAILURE_LIMIT_REACHED');
  const receipt=core.readJson(path.join(failure.p.root,'failure-limit-confirmations',stopHash+'.json'));
  assert.equal(receipt.historicalFailures,6);
  assert.equal(receipt.stopReason,'FAILURE_LIMIT_REACHED');
  assert.equal(receipt.confirmationReason,'verified-readable');
  assert.equal(core.sha(fs.readFileSync(path.join(failure.p.root,'index-before-resume-'+stopHash+'.json'))),stopHash);
  const secondHash=digest(failure.p);
  await assert.rejects(exporter.run(failure.db,failure.p,{resume:stopHash,confirmationReason:'verified-readable',
    read:async()=>assert.fail('reused stale confirmation'),cheerio}),e=>e.code==='RESUME_INDEX_HASH_MISMATCH');
  const safe=await exporter.run(failure.db,failure.p,{resume:secondHash,confirmationReason:'verified-readable',
    read:async()=>{throw new core.ReadFailure('RELAY_BUSY',true);},cheerio});
  assert.equal(safe.reason,'RELAY_BUSY');
  assert.equal(safe.cumulativeFailures,12);
  assert.equal(safe.notAttempted,2);
  assert.equal(digest(failure.p),secondHash);
  await assert.rejects(exporter.run(failure.db,failure.p,{resume:secondHash,confirmationReason:'verified-readable',
    read:async()=>assert.fail('used confirmation was accepted twice'),cheerio}),e=>e.code==='FAILURE_CONFIRMATION_ALREADY_USED');
  const resumedAfterProtection=await exporter.run(failure.db,failure.p,{resume:secondHash,wait:noWait,cheerio,
    read:async article=>{
      assert(failure.entries.slice(13).some(a=>a.id===article.id));
      return body(article);
    }});
  assert.equal(resumedAfterProtection.status,'completed_with_errors');
  assert.equal(resumedAfterProtection.cumulativeFailures,12);
  assert.equal(resumedAfterProtection.saved,3);

  const interrupted=await init('resume',5);
  const seen=[];
  const paused=await exporter.run(interrupted.db,interrupted.p,{read:async article=>{
    seen.push(article.id);
    if(seen.length===2)throw new core.ReadFailure('RATE_LIMITED',true);
    return body(article);
  },wait:noWait,cheerio});
  assert.equal(paused.status,'paused');
  assert.equal(paused.cumulativeFailures,1);
  assert.equal(paused.notAttempted,3);
  const originalHash=records(interrupted.p)[0].hashes.md;
  await assert.rejects(exporter.run(interrupted.db,interrupted.p,{read:async()=>assert.fail('wrong hash'),
    wait:noWait,cheerio,resume:'1'.repeat(64)}),e=>e.code==='RESUME_INDEX_HASH_MISMATCH');
  const resumed=await exporter.run(interrupted.db,interrupted.p,{read:async article=>{
    assert(!seen.includes(article.id)); seen.push(article.id); return body(article);
  },wait:noWait,cheerio,resume:digest(interrupted.p)});
  assert.equal(resumed.saved,4);
  assert.equal(resumed.cumulativeFailures,1);
  assert.equal(resumed.status,'completed_with_errors');
  assert.equal(records(interrupted.p)[0].hashes.md,originalHash);

  const busy=await init('busy',2);
  const busystate=await exporter.run(busy.db,busy.p,{read:async()=>{throw new core.ReadFailure('RELAY_BUSY',true);},wait:noWait,cheerio});
  assert.equal(busystate.status,'paused');
  assert.equal(busystate.failed,0);
  assert.equal(busystate.notAttempted,2);

  const uncertain=await init('uncertain',2);
  const unknown=await exporter.run(uncertain.db,uncertain.p,{read:async()=>{throw new core.ReadFailure('RELAY_CONNECTION_UNCONFIRMED',true);},wait:noWait,cheerio});
  assert.equal(unknown.paused,1);
  const recovered=await exporter.run(uncertain.db,uncertain.p,{read:async article=>{
    assert.equal(article.id,uncertain.entries[1].id);return body(article);
  },wait:noWait,cheerio,resume:digest(uncertain.p)});
  assert.equal(recovered.saved,1);
  assert.equal(recovered.paused,1);

  for(const code of [401,403,409,422,429]){
    const calls=[];
    await assert.rejects(core.readArticle(existing,{id:'fixture',token:'test-only'},async(actual,opts)=>{
      calls.push(actual);
      assert.equal(opts.headers['X-WeWe-Read-Mode'],'strict');
      return new Response('{}',{status:code});
    }),e=>e.stop);
    assert.equal(calls.length,1);
    assert(calls[0].startsWith('http://wewe-platform-local:8090/'));
  }
  assert.throws(()=>core.parseBody({...existing,feed:'Fixture publisher'},
    {...body(existing),html:'<meta property="og:title" content="mismatch"><div id="js_content">article body</div>'},cheerio),
  e=>e.code==='ARTICLE_TITLE_MISMATCH');
  console.log('PASS: separate links and alias ownership, complete pagination, identity, limits, one-time confirmations, resume hashes, saved files, no replay, shared relay stops');
}
main().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  fs.rmSync(directory,{recursive:true,force:true});
});

