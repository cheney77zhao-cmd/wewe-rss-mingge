
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const archiveRoot = process.env.WEEKLY_ARCHIVE_ROOT || '/app/data/content-archive';
const relay = process.env.WEEKLY_RELAY_URL || 'http://wewe-platform-local:8090';
const pauseFile = process.env.WEEKLY_PAUSE_FILE || '/app/data/original-link-resolution.paused';
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const paused = () => fs.existsSync(pauseFile);
const identityKeys = ['id', 'mpId', 'feed', 'title', 'publishTime', 'file'];

class ReadFailure extends Error {
  constructor(code, stop = false) {
    super(code);
    this.code = code;
    this.stop = stop;
  }
}

function requireState(condition, code) {
  if (!condition) throw new ReadFailure(code, true);
}

function scopedPeriod(env = process.env) {
  const { WEEKLY_SLUG: slug, WEEKLY_START: start, WEEKLY_END_EXCLUSIVE: end } = env;
  const format = /^\d{4}-\d{2}-\d{2}T00:00:00\+08:00$/;
  requireState(/^\d{8}-\d{8}$/.test(slug || '') && format.test(start || '') && format.test(end || ''), 'INVALID_PERIOD');
  const from = Date.parse(start);
  const until = Date.parse(end);
  const stamp = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 10).replace(/-/g, '');
  requireState(Number.isFinite(from) && Number.isFinite(until) && until > from && until - from <= 15 * 86400000 &&
    slug === stamp(from) + '-' + stamp(until - 86400000), 'INVALID_PERIOD');
  return {slug, start, end, from: from / 1000, until: until / 1000, root: path.join(archiveRoot, slug)};
}

function atomicWrite(file, content, exclusive = false) {
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, content, {flag: 'wx', mode: 0o600});
    if (exclusive) fs.linkSync(temp, file);
    else fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

const atomicJson = (file, value, exclusive) => atomicWrite(file, JSON.stringify(value, null, 2), exclusive);
const within = (row, period) => row.publishTime >= period.from && row.publishTime < period.until;
const sameIdentity = (left, right) => identityKeys.every(k => left[k] === right[k]);

function articleRef(id, mpId) {
  if (typeof id !== 'string' || !/^MP_WXS_\d+$/.test(mpId)) return null;
  if (id.startsWith('MP_WXS_') && !id.startsWith(mpId + '_')) return null;
  const ref = id.startsWith(mpId + '_') ? id.slice(mpId.length + 1) : id;
  if (/^WR[A-Za-z0-9_~-]{23,1024}$/.test(ref)) return {kind: 'weread', ref};
  if (/^[A-Za-z0-9_-]{10,128}$/.test(ref)) return {kind: 'native', ref};
  return null;
}

function parseListArticle(row, mpId) {
  requireState(row && articleRef(row.id, mpId) && typeof row.title === 'string' && row.title.trim() &&
    Number.isSafeInteger(row.publishTime) && row.publishTime > 0 &&
    (row.picUrl === undefined || typeof row.picUrl === 'string'), 'LIST_IDENTITY_INVALID');
  const {id, title, publishTime, picUrl = '', originalUrl} = row;
  return {article: {id, mpId, title, publishTime, picUrl}, originalUrl};
}

function articleIdentity(article, feed) {
  requireState(typeof feed === 'string' && typeof article.title === 'string' && article.title.trim() &&
    Number.isSafeInteger(article.publishTime) && article.publishTime > 0 &&
    articleRef(article.id, article.mpId), 'ARTICLE_IDENTITY_INVALID');
  const safe = feed.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80).replace(/[. ]+$/, '') || 'publisher';
  return {
    id: article.id, mpId: article.mpId, feed, title: article.title,
    publishTime: article.publishTime, file: safe + '/' + sha(article.id).slice(0, 20),
  };
}

function officialUrl(value, article, allowShort = false) {
  if (typeof value !== 'string' || value.length > 4096 || !value.startsWith('https://mp.weixin.qq.com/')) return null;
  try {
    const url = new URL(value);
    if (url.origin !== 'https://mp.weixin.qq.com' || url.username || url.password) return null;
    const short = /^\/s\/([A-Za-z0-9_-]{22})$/.exec(url.pathname);
    if (short) return allowShort || articleRef(article.id, article.mpId)?.ref === short[1] ? url.href : null;
    const keys = ['__biz', 'mid', 'idx', 'sn'];
    if (url.pathname !== '/s' || !keys.every(key => url.searchParams.getAll(key).length === 1 && url.searchParams.get(key))) return null;
    const biz = url.searchParams.get('__biz');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(biz)) return null;
    const account = Buffer.from(biz, 'base64').toString('ascii');
    if (!/^\d+$/.test(account) || 'MP_WXS_' + account !== article.mpId) return null;
    return 'https://mp.weixin.qq.com/s?' + new URLSearchParams(keys.map(k => [k, url.searchParams.get(k)]));
  } catch {
    return null;
  }
}

async function ensureLinks(db) {
  await db.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS article_original_links (' +
    'article_id TEXT PRIMARY KEY NOT NULL, mp_id TEXT NOT NULL, title TEXT NOT NULL, publish_time INTEGER NOT NULL,' +
    'url TEXT, source TEXT NOT NULL, reason TEXT, updated_at INTEGER NOT NULL)');
}

async function saveLink(db, article, value, source, reason = null) {
  const link = officialUrl(value, article, source === 'weread');
  if (!link && !reason) return;
  await db.$executeRawUnsafe(
    'INSERT INTO article_original_links (article_id,mp_id,title,publish_time,url,source,reason,updated_at) VALUES(?,?,?,?,?,?,?,?) ' +
    'ON CONFLICT(article_id) DO UPDATE SET url=excluded.url,source=excluded.source,reason=excluded.reason,updated_at=excluded.updated_at ' +
    'WHERE article_original_links.url IS NULL AND excluded.url IS NOT NULL AND article_original_links.mp_id=excluded.mp_id ' +
    'AND article_original_links.title=excluded.title AND article_original_links.publish_time=excluded.publish_time',
    article.id, article.mpId, article.title, article.publishTime, link, source, link ? null : reason, Math.floor(Date.now() / 1000),
  );
}

// Preserve old aliases and identities. A URL on an alias is never transferred just because its metadata matches.
async function ingestArticle(db, publisher, incoming) {
  const {article, originalUrl} = parseListArticle(incoming, publisher);
  const saved = await db.$transaction(async tx => {
    const exact = await tx.article.findUnique({where: {id: article.id}});
    requireState(!exact || exact.mpId === publisher, 'LIST_PUBLISHER_MISMATCH');
    if (exact) return {row: exact, created: false};
    if (article.picUrl) {
      const aliases = await tx.article.findMany({
        where: {mpId: publisher, title: article.title, publishTime: article.publishTime, picUrl: article.picUrl}, take: 2,
      });
      requireState(aliases.length < 2, 'LIST_ALIAS_AMBIGUOUS');
      if (aliases.length === 1) return {row: aliases[0], created: false};
    }
    return {row: await tx.article.create({data: article}), created: true};
  });
  const {row} = saved;
  if (row.id === article.id && row.title === article.title && row.publishTime === article.publishTime &&
      officialUrl(originalUrl, article)) {
    await saveLink(db, row, originalUrl, 'subscription');
  } else if (articleRef(row.id, row.mpId).kind === 'weread') {
    await saveLink(db, row, null, 'subscription', 'pending');
  }
  return saved;
}

async function bounded(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) throw new ReadFailure('EMPTY_RESPONSE', true);
  const chunks = [];
  let size = 0;
  while (true) {
    const {value, done} = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new ReadFailure('RESPONSE_TOO_LARGE', true);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

const relayCodes = new Set([
  'ARTICLE_BODY_WITHOUT_OFFICIAL_URL', 'MISSING_ORIGINAL_URL', 'ARTICLE_ACCOUNT_MISMATCH', 'ARTICLE_ACCOUNT_UNVERIFIED',
  'ARTICLE_BODY_MISSING', 'UPSTREAM_BODY_EMPTY', 'UPSTREAM_CONTENT_SHAPE',
]);
const stoppedCodes = new Set(['ARTICLE_BODY_MISSING', 'UPSTREAM_BODY_EMPTY', 'UPSTREAM_CONTENT_SHAPE']);
const protectedStatus = {401: 'AUTH_REQUIRED', 403: 'ACCESS_DENIED', 409: 'RELAY_BUSY', 422: 'VERIFICATION_REQUIRED', 429: 'RATE_LIMITED'};

async function relayRequest(publisher, resource, query, account, fetcher = fetch) {
  if (paused()) throw new ReadFailure('COLLECTION_PAUSED', true);
  requireState(/^MP_WXS_\d+$/.test(publisher) && ['articles', 'article-content'].includes(resource), 'RELAY_INPUT_INVALID');
  const url = relay.replace(/\/$/, '') + '/api/v2/platform/mps/' + publisher + '/' + resource + '?' + new URLSearchParams(query);
  let response;
  try {
    response = await fetcher(url, {
      headers: {xid: account.id, Authorization: 'Bearer ' + account.token, 'X-WeWe-Read-Mode': 'strict'},
      signal: AbortSignal.timeout(95000), redirect: 'error',
    });
  } catch {
    throw new ReadFailure('RELAY_CONNECTION_UNCONFIRMED', true);
  }
  if (!response.ok) {
    if (protectedStatus[response.status]) throw new ReadFailure(protectedStatus[response.status], true);
    let error = {};
    try { error = JSON.parse(await bounded(response, 4096)) || {}; } catch {}
    const code = relayCodes.has(error.code) ? error.code : 'RELAY_HTTP_' + response.status;
    throw new ReadFailure(code, stoppedCodes.has(code));
  }
  try {
    return JSON.parse(await bounded(response, 12 * 1024 * 1024));
  } catch (error) {
    if (error instanceof ReadFailure) throw error;
    throw new ReadFailure('RELAY_RESPONSE_INVALID', true);
  }
}

async function readArticle(article, account, fetcher = fetch) {
  const reference = articleRef(article.id, article.mpId);
  requireState(reference, 'ARTICLE_IDENTITY_INVALID');
  if (reference.kind === 'weread') return relayRequest(article.mpId, 'article-content', {id: article.id}, account, fetcher);
  if (paused()) throw new ReadFailure('COLLECTION_PAUSED', true);
  // Only an original native identifier starts here. A rejected WR request never falls back to another channel.
  const url = 'https://mp.weixin.qq.com/s/' + reference.ref;
  let response;
  try {
    response = await fetcher(url, {headers: {'User-Agent': 'Mozilla/5.0'}, signal: AbortSignal.timeout(30000), redirect: 'error'});
  } catch {
    throw new ReadFailure('NATIVE_CONNECTION_UNCONFIRMED', true);
  }
  if (!response.ok) throw new ReadFailure('NATIVE_HTTP_' + response.status, Boolean(protectedStatus[response.status]));
  return {html: await bounded(response, 12 * 1024 * 1024), url};
}

function parseBody(article, sourced, cheerio) {
  if (!sourced || typeof sourced.html !== 'string') throw new ReadFailure('ARTICLE_BODY_MISSING', true);
  const $ = cheerio.load(sourced.html);
  let content = $('#js_content,.rich_media_content').first();
  if (!content.length) {
    const match = sourced.html.match(/content_noencode:\s*'((?:\\.|[^'\\])*)'/);
    if (!match) throw new ReadFailure('ARTICLE_BODY_MISSING', true);
    const decode = (_, x) => x[0] === 'x' || x[0] === 'u' ? String.fromCharCode(parseInt(x.slice(1),16)) :
      ({n:'\n',r:'\r',t:'\t'}[x] || x);
    content = $('<div id="js_content"></div>').text(match[1].replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|n|r|t|'|"|\\)/g, decode));
  }
  const norm = value => (value || '').normalize('NFKC').replace(/\s+/g, '');
  const titles = [$('meta[property="og:title"]').attr('content'), $('#activity-name').text(), $('title').text()];
  if (!titles.some(title => norm(title) === norm(article.title))) throw new ReadFailure('ARTICLE_TITLE_MISMATCH');
  const publisher = [$('#js_name').text(), $('meta[property="og:article:author"]').attr('content'), $('meta[name="author"]').attr('content')];
  const shortVerified = publisher.some(name => norm(name) === norm(article.feed));
  const nativeMetadata = articleRef(article.id,article.mpId).kind === 'native' ?
    officialUrl($('meta[property="og:url"]').attr('content'),article,shortVerified) : null;
  const url = officialUrl(sourced.url, article, shortVerified) || nativeMetadata;
  if (!url) throw new ReadFailure('ARTICLE_ORIGINAL_UNVERIFIED');
  content.find('script,style,noscript,iframe,object,embed,form,base,meta,link').remove();
  content.find('*').each((_, element) => {
    for (const key of Object.keys(element.attribs || {})) {
      if (/^on/i.test(key) || /^\s*(?:javascript|vbscript):/i.test(element.attribs[key])) $(element).removeAttr(key);
    }
  });
  content.find('img').each((_, element) => {
    const src = $(element).attr('data-src');
    if (src?.startsWith('https://')) $(element).attr('src', src);
  });
  const html = content.html();
  content.find('p,div,section,h1,h2,h3,h4,li,br').append('\n');
  const text = content.text().replace(/\u00a0/g, ' ').split('\n').map(line => line.trim()).filter(Boolean).join('\n\n');
  const images = content.find('img').map((_, element) => $(element).attr('src')).get().filter(src => /^https:\/\//.test(src || ''));
  if (text.length < 30 && images.length === 0) throw new ReadFailure('ARTICLE_BODY_MISSING', true);
  return {url, html, text, images};
}

function verifySaved(root, row) {
  const files = ['md', 'html', 'json'];
  return files.every(ext => {
    const p = path.join(root, row.file + '.' + ext);
    return fs.existsSync(p) && row.hashes?.[ext] === sha(fs.readFileSync(p));
  });
}

const escape = value => value.replace(/[&<>"]/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[ch]));
function writeSaved(root, record, content) {
  const {url, html, text, images} = content;
  const date = new Date(record.publishTime * 1000).toLocaleString('zh-CN', {timeZone:'Asia/Shanghai'});
  const folder = path.join(root, record.file);
  fs.mkdirSync(path.dirname(folder), {recursive:true, mode:0o700});
  const imageOnly = text.length < 30 && images.length > 0;
  const metadata = {...record, status:'saved', url, savedAt:content.savedAt, characters:text.length, imageOnly, imageLinks:images};
  const files = {
    md:'# ' + record.title + '\n\n公众号：' + record.feed + '\n\n发布时间：' + date + '\n\n原文：' + url +
      '\n\n---\n\n' + text + (imageOnly ? '\n\n' + images.map((url, i) => '![原文图片' + (i + 1) + '](' + url + ')').join('\n\n') : ''),
    html:'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>' + escape(record.title) +
      '</title><body><h1>' + escape(record.title) + '</h1>' + html + '</body></html>',
    json:JSON.stringify({...metadata, body:text}, null, 2),
  };
  const hashes = {};
  for (const [ext, value] of Object.entries(files)) {
    const file = folder + '.' + ext;
    hashes[ext] = sha(value);
    if (fs.existsSync(file)) requireState(sha(fs.readFileSync(file)) === hashes[ext], 'ARCHIVE_FILE_CONFLICT');
    else atomicWrite(file, value, true);
  }
  return {...metadata, hashes};
}

function runtimeDb() {
  requireState(process.env.DATABASE_TYPE === 'sqlite', 'WEEKLY_REQUIRES_SQLITE');
  return new (require('/app/node_modules/@prisma/client').PrismaClient)();
}
module.exports = {
  sha, readJson, delay, paused, ReadFailure, requireState, scopedPeriod, atomicJson, atomicWrite, within,
  sameIdentity, articleIdentity, articleRef, officialUrl, ensureLinks, saveLink, ingestArticle, relayRequest,
  readArticle, parseBody, verifySaved, writeSaved, runtimeDb,
};

