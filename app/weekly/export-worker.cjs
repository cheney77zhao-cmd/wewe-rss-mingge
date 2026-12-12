
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const core = require(process.env.WEEKLY_CORE_PATH || './weekly-core.cjs');
const {
  sha, readJson, delay, paused, ReadFailure, requireState, scopedPeriod, atomicJson,
  sameIdentity, articleIdentity, ensureLinks, saveLink, readArticle, parseBody, verifySaved, writeSaved, runtimeDb,
} = core;

const FAILURE_LIMIT = 6;
const CONFIRMATION_REASON = 'verified-readable';
const STOP_REASON = 'FAILURE_LIMIT_REACHED';
const confirmationDir = period => path.join(period.root, 'failure-limit-confirmations');

function latestConfirmation(period, snapshot) {
  const directory = confirmationDir(period);
  if (!fs.existsSync(directory)) return null;
  const receipts = fs.readdirSync(directory)
    .filter(file => /^[a-f0-9]{64}\.json$/.test(file))
    .map(file => {
      const hash = file.slice(0, -5);
      const receipt = readJson(path.join(directory, file));
      const stopped = fs.readFileSync(path.join(period.root, 'index-before-resume-' + hash + '.json'));
      const rows = JSON.parse(stopped);
      requireState(receipt.version === 1 && receipt.slug === period.slug && receipt.indexSha256 === hash &&
        receipt.stopReason === STOP_REASON && receipt.confirmationReason === CONFIRMATION_REASON &&
        sha(stopped) === hash && Array.isArray(rows) && rows.length === snapshot.articles.length &&
        rows.every((row,i) => sameIdentity(row,snapshot.articles[i])) &&
        receipt.historicalFailures === rows.filter(row => row.status === 'failed').length &&
        rows.some(row => row.status === 'not_attempted') && Number.isFinite(Date.parse(receipt.confirmedAt)),
      'FAILURE_CONFIRMATION_INVALID');
      return receipt;
    })
    .sort((a,b) => a.historicalFailures - b.historicalFailures);
  for (let i = 0; i < receipts.length; i++) {
    requireState(receipts[i].historicalFailures === (i + 1) * FAILURE_LIMIT, 'FAILURE_CONFIRMATION_INVALID');
  }
  return receipts.at(-1) || null;
}

function confirmFailureLimit(period, resume, reason, previous, failed, hasPending, current) {
  const directory = confirmationDir(period);
  const receiptFile = path.join(directory, resume + '.json');
  requireState(!fs.existsSync(receiptFile), 'FAILURE_CONFIRMATION_ALREADY_USED');
  requireState(reason === CONFIRMATION_REASON && hasPending &&
    previous?.status === 'paused' && previous.reason === STOP_REASON &&
    previous.indexSha256 === resume && previous.cumulativeFailures === failed &&
    failed - (current?.historicalFailures || 0) === FAILURE_LIMIT, 'FAILURE_CONFIRMATION_INELIGIBLE');
  requireState(!paused(), 'COLLECTION_PAUSED');
  const receipt = {version:1,slug:period.slug,indexSha256:resume,stopReason:STOP_REASON,
    confirmationReason:reason,historicalFailures:failed,confirmedAt:new Date().toISOString()};
  fs.mkdirSync(directory,{recursive:true,mode:0o700});
  atomicJson(receiptFile,receipt,true);
  return receipt;
}

function assertVerification(period, feeds) {
  const state = readJson(path.join(period.root,'verification.json'));
  const raw = fs.readFileSync(path.join(period.root,'pagination-check.json'));
  const rows = JSON.parse(raw);
  const ids = feeds.map(f => f.id);
  requireState(state.version === 1 && state.status === 'completed' && state.slug === period.slug &&
    state.start === period.start && state.end === period.end && state.checked === ids.length &&
    JSON.stringify(state.feeds) === JSON.stringify(ids) && state.paginationSha256 === sha(raw) &&
    rows.length === ids.length && rows.every((row, i) => row.id === ids[i] && row.boundaryReached && !row.error),
  'VERIFICATION_NOT_COMPLETE');
}

function rejectPartialFiles(root, row) {
  if (['md','html','json'].some(ext => fs.existsSync(path.join(root, row.file + '.' + ext)))) {
    throw new ReadFailure('ARCHIVE_FILE_CONFLICT', true);
  }
}

function makeSnapshot(period, articles, feeds) {
  const byId = new Map(feeds.map(f => [f.id,f.name]));
  const rows = articles.map(article => articleIdentity(article, byId.get(article.mpId)));
  return {version:2, slug:period.slug, start:period.start, end:period.end, feeds, articles:rows};
}

function verifyIndex(root, expected, fileSha) {
  const raw = fs.readFileSync(path.join(root,'index.json'));
  requireState(sha(raw) === fileSha, 'RESUME_INDEX_HASH_MISMATCH');
  const index = JSON.parse(raw);
  requireState(Array.isArray(index) && index.length === expected.articles.length, 'RESUME_SCOPE_CHANGED');
  for (let i = 0; i < index.length; i++) {
    const row = index[i], original = expected.articles[i];
    requireState(sameIdentity(row,original) && ['saved','failed','paused','not_attempted'].includes(row.status),
      'RESUME_SCOPE_CHANGED');
    if (row.status === 'saved') requireState(verifySaved(root,row), 'SAVED_ARCHIVE_HASH_MISMATCH');
  }
  return index;
}

async function run(db, period = scopedPeriod(), options = {}) {
  const parser = options.cheerio || require('/app/node_modules/cheerio');
  const read = options.read || readArticle;
  const wait = options.wait || delay;
  const resume = options.resume ?? process.env.WEEKLY_RESUME_INDEX_SHA256;
  const confirmationReason = options.confirmationReason ?? process.env.WEEKLY_CONFIRM_FAILURE_LIMIT_REASON;
  requireState(!confirmationReason || resume, 'FAILURE_CONFIRMATION_REQUIRES_RESUME');
  requireState(!paused(), 'COLLECTION_PAUSED');
  const indexFile = path.join(period.root,'index.json');
  const snapshotFile = path.join(period.root,'snapshot.json');
  const progressFile = path.join(period.root,'progress.json');
  const accounts = await db.account.findMany({where:{status:1},take:2});
  requireState(accounts.length === 1, 'READING_ACCOUNT_NOT_UNAMBIGUOUS');
  const feeds = await db.feed.findMany({orderBy:{id:'asc'}});
  requireState(feeds.length > 0, 'NO_SUBSCRIPTIONS');

  let snapshot;
  let index;
  let previous;
  if (resume) {
    requireState(/^[0-9a-f]{64}$/.test(resume), 'RESUME_INDEX_HASH_INVALID');
    snapshot = readJson(snapshotFile);
    requireState(snapshot.version === 2 && snapshot.slug === period.slug && snapshot.start === period.start &&
      snapshot.end === period.end && Array.isArray(snapshot.articles), 'RESUME_SNAPSHOT_INVALID');
    index = verifyIndex(period.root, snapshot, resume);
    if (fs.existsSync(progressFile)) {
      previous = readJson(progressFile);
      requireState(!['completed','completed_with_errors'].includes(previous.status), 'ARCHIVE_ALREADY_FINISHED');
    }
    const previousIndex = path.join(period.root,'index-before-resume-' + resume + '.json');
    if (!fs.existsSync(previousIndex)) core.atomicWrite(previousIndex,fs.readFileSync(indexFile),true);
  } else {
    requireState(!fs.existsSync(indexFile), 'RESUME_HASH_REQUIRED');
    assertVerification(period,feeds);
    const articles = await db.article.findMany({
      where:{mpId:{in:feeds.map(f=>f.id)},publishTime:{gte:period.from,lt:period.until}},
      orderBy:[{mpId:'asc'},{publishTime:'asc'},{id:'asc'}],
    });
    snapshot = makeSnapshot(period,articles,feeds.map(f=>({id:f.id,name:f.mpName})));
    index = snapshot.articles.map(article=>({...article,status:'not_attempted'}));
    for (const row of index) rejectPartialFiles(period.root,row);
    // One atomic index is the authoritative execution ledger. The separate snapshot is immutable.
    if (fs.existsSync(snapshotFile)) {
      const existing=readJson(snapshotFile);
      requireState(JSON.stringify(existing)===JSON.stringify(snapshot), 'INITIAL_SNAPSHOT_SCOPE_CHANGED');
    } else atomicJson(snapshotFile,snapshot,true);
    atomicJson(indexFile,index,true);
  }

  const count = status => index.filter(row => row.status === status).length;
  let failed = count('failed');
  let confirmation = latestConfirmation(period,snapshot);
  requireState(!confirmation || failed >= confirmation.historicalFailures, 'FAILURE_CONFIRMATION_INVALID');
  if (confirmationReason) {
    confirmation = confirmFailureLimit(period,resume,confirmationReason,previous,failed,
      count('not_attempted') > 0,confirmation);
  }
  const historicalFailures = confirmation?.historicalFailures || 0;
  const failuresSinceConfirmation = () => failed - historicalFailures;
  const persist = (status, reason = null) => {
    const raw = JSON.stringify(index,null,2);
    core.atomicWrite(indexFile,raw);
    const state = {
      version:2, slug:period.slug, start:period.start, end:period.end, status, reason,
      target:index.length,saved:count('saved'),failed:count('failed'),paused:count('paused'),
      notAttempted:count('not_attempted'),cumulativeFailures:failed,failuresSinceConfirmation:failuresSinceConfirmation(),
      indexSha256:sha(raw),failureLimitConfirmation:confirmation,updatedAt:new Date().toISOString(),
    };
    atomicJson(progressFile,state);
    return state;
  };
  if (failuresSinceConfirmation() >= FAILURE_LIMIT) return persist('paused',STOP_REASON);
  let stop = null;
  await ensureLinks(db);

  async function finish(i, article, pendingFile, prepared) {
    requireState(sameIdentity(article,prepared.article) && typeof prepared.content?.html === 'string' &&
      typeof prepared.content?.text === 'string' && Array.isArray(prepared.content?.images) &&
      typeof prepared.content?.savedAt === 'string' && core.officialUrl(prepared.content.url,article,true),
      'PENDING_ARCHIVE_INVALID');
    await saveLink(db,article,prepared.content.url,core.articleRef(article.id,article.mpId).kind === 'weread'?'weread':'native');
    index[i]=writeSaved(period.root,article,prepared.content);
    persist('running');
    fs.unlinkSync(pendingFile);
  }

  try {
    for (let i=0; i<index.length; i++) {
      const row=index[i], article=snapshot.articles[i];
      if (row.status === 'saved' || row.status === 'failed') continue;
      const current = await db.article.findUnique({where:{id:article.id}});
      requireState(current && current.mpId===article.mpId && current.title===article.title &&
        current.publishTime===article.publishTime, 'ARTICLE_SCOPE_CHANGED');
      const pendingFile=path.join(period.root,'.pending',sha(article.id)+'.json');
      if (fs.existsSync(pendingFile)) {
        await finish(i,article,pendingFile,readJson(pendingFile));
        continue;
      }
      // A process can die after dispatch. Preserve that unknown outcome without fetching it again.
      if (row.status === 'paused') continue;
      rejectPartialFiles(period.root,article);
      if (paused()) { stop='COLLECTION_PAUSED'; break; }
      index[i]={...article,status:'paused',error:'ATTEMPT_UNCONFIRMED'};
      persist('running');
      let content;
      try {
        content=parseBody(article,await read(article,accounts[0]),parser);
      } catch (error) {
        const known=error instanceof ReadFailure;
        const reason=known?error.code:'UNEXPECTED_LOCAL_ERROR';
        if (reason==='COLLECTION_PAUSED' || reason==='RELAY_BUSY') {
          // The coordinator explicitly confirmed no upstream operation started.
          index[i]={...article,status:'not_attempted'};
        } else if (known && !/_UNCONFIRMED$/.test(reason)) {
          failed++;
          index[i]={...article,status:'failed',error:reason};
        } else {
          index[i]={...article,status:'paused',error:reason};
        }
        if (failuresSinceConfirmation() >= FAILURE_LIMIT) stop=STOP_REASON;
        else if (!known || error.stop) stop=reason;
        persist(stop?'paused':'running',stop);
        if (stop) break;
        await wait(3000);
        continue;
      }
      const prepared={article,content:{...content,savedAt:new Date().toISOString()}};
      fs.mkdirSync(path.dirname(pendingFile),{recursive:true,mode:0o700});
      atomicJson(pendingFile,prepared,true);
      await finish(i,article,pendingFile,prepared);
      await wait(3000);
    }
  } catch (error) {
    stop=error instanceof ReadFailure?error.code:'UNEXPECTED_LOCAL_ERROR';
  }

  const state = persist(stop?'paused':index.every(row=>row.status==='saved')?'completed':'completed_with_errors',stop);
  const lines = ['# 本期公众号正文归档','','正文、配图引用和未成功原因按条记录。','',
    ...index.map((row,i)=>String(i+1)+'. '+row.feed+'｜'+row.title+'｜'+
      ({saved:'[正文]('+encodeURI(row.file+'.md')+')',not_attempted:'未尝试',paused:'状态待确认',failed:'未保存'}[row.status])+
      (row.error?'（'+row.error+'）':''))];
  core.atomicWrite(path.join(period.root,'目录.md'),lines.join('\n')+'\n');
  return state;
}

if (require.main === module) {
  const db=runtimeDb();
  run(db).then(state=>console.log(JSON.stringify(state))).catch(error=>{
    console.error(error instanceof ReadFailure ? error.code : 'UNEXPECTED_LOCAL_ERROR');
    process.exitCode=1;
  }).finally(()=>db.$disconnect());
}
module.exports={run};

