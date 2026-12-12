
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const core = require(process.env.WEEKLY_CORE_PATH || './weekly-core.cjs');
const {
  sha, delay, paused, ReadFailure, requireState, scopedPeriod, atomicJson, within,
  ensureLinks, ingestArticle, relayRequest, runtimeDb,
} = core;
const MAX_PAGES = 40;
const PAGE_SIZE = 20;

async function run(db, period = scopedPeriod(), request = relayRequest, wait = delay) {
  const receipts = [];
  const listFile = path.join(period.root, 'pagination-check.json');
  const verificationFile = path.join(period.root, 'verification.json');
  requireState(!paused(), 'COLLECTION_PAUSED');
  requireState(!fs.existsSync(path.join(period.root, 'index.json')), 'ARCHIVE_ALREADY_STARTED');
  const accounts = await db.account.findMany({where:{status:1}, take:2});
  requireState(accounts.length === 1, 'READING_ACCOUNT_NOT_UNAMBIGUOUS');
  const feeds = await db.feed.findMany({orderBy:{id:'asc'}});
  requireState(feeds.length > 0, 'NO_SUBSCRIPTIONS');
  await ensureLinks(db);
  fs.mkdirSync(period.root, {recursive:true, mode:0o700});
  if (fs.existsSync(listFile)) {
    const old = fs.readFileSync(listFile);
    const archive = path.join(period.root, 'pagination-before-' + sha(old) + '.json');
    if (!fs.existsSync(archive)) core.atomicWrite(archive, old, true);
  }
  atomicJson(verificationFile, {version:1, slug:period.slug, start:period.start, end:period.end, status:'running'});
  let stop = null;
  let failures = 0;
  for (const feed of feeds) {
    let page = 0;
    let added = 0;
    let boundaryReached = false;
    let error = null;
    const seen = new Set();
    const listed = new Set();
    const existing = await db.article.count({
      where:{mpId:feed.id,publishTime:{gte:period.from,lt:period.until}},
    });
    if (paused()) { stop = 'COLLECTION_PAUSED'; break; }
    try {
      for (page = 1; page <= MAX_PAGES; page++) {
        const rows = await request(feed.id, 'articles', {page}, accounts[0]);
        requireState(Array.isArray(rows) && rows.length <= PAGE_SIZE, 'LIST_RESPONSE_INVALID');
        if (rows.length && rows.every(row => seen.has(row.id))) throw new ReadFailure('PAGINATION_REPEATED');
        for (const row of rows) {
          requireState(row && Number.isSafeInteger(row.publishTime), 'LIST_IDENTITY_INVALID');
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          if (within(row, period)) {
            const result = await ingestArticle(db, feed.id, row);
            listed.add(result.row.id);
            if (result.created) added++;
          }
        }
        boundaryReached = rows.length < PAGE_SIZE || rows.some(row => row.publishTime < period.from);
        if (boundaryReached) break;
        await wait(3000);
      }
      if (!boundaryReached) throw new ReadFailure('PAGINATION_BOUNDARY_UNREACHED');
    } catch (failure) {
      error = failure instanceof ReadFailure ? failure.code : 'UNEXPECTED_LOCAL_ERROR';
      failures++;
      if (!(failure instanceof ReadFailure) || failure.stop || failures >= 6) stop = error;
    }
    receipts.push({id:feed.id,name:feed.mpName,pages:Math.min(page,MAX_PAGES),boundaryReached,listed:listed.size,existing,missingAdded:added,error});
    atomicJson(listFile, receipts);
    if (stop) break;
    await wait(3000);
  }
  if (!fs.existsSync(listFile) || receipts.length === 0) atomicJson(listFile, receipts);
  const status = stop ? 'paused' : failures ? 'completed_with_errors' : 'completed';
  const state = {
    version:1, slug:period.slug, start:period.start, end:period.end, status,
    feeds:feeds.map(feed => feed.id), checked:receipts.length, failures, stop,
    paginationSha256:sha(fs.readFileSync(listFile)), finishedAt:new Date().toISOString(),
  };
  atomicJson(verificationFile, state);
  return state;
}

if (require.main === module) {
  const db = runtimeDb();
  run(db).then(state => console.log(JSON.stringify(state))).catch(error => {
    console.error(error instanceof ReadFailure ? error.code : 'UNEXPECTED_LOCAL_ERROR');
    process.exitCode = 1;
  }).finally(() => db.$disconnect());
}
module.exports = {run};

