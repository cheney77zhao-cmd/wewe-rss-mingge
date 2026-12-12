import { existsSync } from 'node:fs';
import { PrismaService } from '@server/prisma/prisma.service';
import { isWeReadReference } from './article-url';

export type ArticleIdentity = { id: string; mpId: string; title: string; publishTime: number };
type LinkRecord = {
  article_id: string; mp_id: string; title: string; publish_time: number;
  url: string | null; source: string; reason: string | null;
};

export const PAUSE_PATH = process.env.WEWE_ORIGINAL_LINK_PAUSE_FILE || '/app/data/original-link-resolution.paused';
export const originalLinksPaused = () => existsSync(PAUSE_PATH);

export function officialArticleUrl(raw: unknown, article: ArticleIdentity, source: string): string | null {
  if (typeof raw !== 'string' || raw.length > 4096 || !/^https:\/\/mp\.weixin\.qq\.com\//.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.origin !== 'https://mp.weixin.qq.com' || url.username || url.password) return null;
    const short = /^\/s\/([A-Za-z0-9_-]{22})$/.exec(url.pathname)?.[1];
    if (short) {
      // A list short link can only prove identity when it matches the supplied native ID.
      const reference = article.id.startsWith(article.mpId + '_') ? article.id.slice(article.mpId.length + 1) : article.id;
      return short === reference || source === 'weread' || source === 'verified-archive' ? raw : null;
    }
    if (url.pathname !== '/s' || !['__biz', 'mid', 'idx', 'sn'].every(key => {
      const values = url.searchParams.getAll(key);
      return values.length === 1 && values[0].length > 0;
    })) return null;
    const biz = url.searchParams.get('__biz')!;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(biz)) return null;
    const account = Buffer.from(biz, 'base64').toString('ascii');
    return /^\d+$/.test(account) && 'MP_WXS_' + account === article.mpId ? raw : null;
  } catch {
    return null;
  }
}

export const linkReasons: Record<string, string> = {
  paused: '微信读书请求已暂停，已有原文链接仍可打开',
  pending: '尚未取得可验证的微信原文链接',
  'in-progress': '原文解析尚未确认结果',
  MISSING_ORIGINAL_URL: '来源未提供可验证的微信原文链接',
  ARTICLE_BODY_WITHOUT_OFFICIAL_URL: '来源返回内容，但未提供可验证的微信原文链接',
  UPSTREAM_CONTENT_SHAPE: '来源响应格式不支持，尚未取得原文链接',
  UPSTREAM_BODY_EMPTY: '来源返回空内容，尚未取得原文链接',
  ARTICLE_BODY_MISSING: '来源未返回可识别正文，尚未取得原文链接',
  ARTICLE_ACCOUNT_MISMATCH: '原文链接的公众号编号与订阅不一致',
  ARTICLE_ACCOUNT_UNVERIFIED: '无法核验原文链接的公众号编号',
  verification: '来源要求登录或人工验证，解析已暂停',
  limited: '来源限制访问频次，解析已暂停',
  failed: '本次原文解析未成功',
};

export class OriginalLinks {
  private static ready = new WeakMap<PrismaService, Promise<unknown>>();

  constructor(private readonly db: PrismaService) {}

  get supported() { return process.env.DATABASE_TYPE === 'sqlite'; }

  private ensureTable() {
    let pending = OriginalLinks.ready.get(this.db);
    if (!pending) {
      pending = this.db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS article_original_links (
        article_id TEXT PRIMARY KEY NOT NULL,
        mp_id TEXT NOT NULL,
        title TEXT NOT NULL,
        publish_time INTEGER NOT NULL,
        url TEXT,
        source TEXT NOT NULL,
        reason TEXT,
        updated_at INTEGER NOT NULL
      )`).catch((error) => {
        OriginalLinks.ready.delete(this.db);
        throw error;
      });
      OriginalLinks.ready.set(this.db, pending);
    }
    return pending;
  }

  async read(articles: ArticleIdentity[]) {
    const links = new Map<string, { url: string | null; reason: string | null }>();
    if (!this.supported || articles.length === 0) return links;
    await this.ensureTable();
    // Keep below the SQLite bound-parameter limit even for the largest API page.
    for (let offset = 0; offset < articles.length; offset += 400) {
      const batch = articles.slice(offset, offset + 400);
      const rows = await this.db.$queryRawUnsafe<LinkRecord[]>(
        'SELECT article_id,mp_id,title,publish_time,url,source,reason FROM article_original_links WHERE article_id IN (' +
        batch.map(() => '?').join(',') + ')', ...batch.map(({ id }) => id),
      );
      const byId = new Map(rows.map(row => [row.article_id, row]));
      for (const article of batch) {
        const row = byId.get(article.id);
        if (row && row.mp_id === article.mpId && row.title === article.title && Number(row.publish_time) === article.publishTime) {
          links.set(article.id, { url: officialArticleUrl(row.url, article, row.source), reason: row.reason });
        }
      }
    }
    return links;
  }

  async save(article: ArticleIdentity, source: string, raw: unknown, reason: string | null = null) {
    if (!this.supported) return;
    const url = officialArticleUrl(raw, article, source);
    if (!url && !reason) return;
    await this.ensureTable();
    await this.db.$executeRawUnsafe(`INSERT INTO article_original_links
      (article_id,mp_id,title,publish_time,url,source,reason,updated_at) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(article_id) DO UPDATE SET mp_id=excluded.mp_id,title=excluded.title,
      publish_time=excluded.publish_time,url=excluded.url,source=excluded.source,reason=excluded.reason,
      updated_at=excluded.updated_at
      WHERE article_original_links.mp_id=excluded.mp_id
        AND article_original_links.title=excluded.title
        AND article_original_links.publish_time=excluded.publish_time
        AND article_original_links.url IS NULL
        AND (excluded.reason IS NULL OR excluded.reason <> 'pending')`,
      article.id, article.mpId, article.title, article.publishTime, url, source, url ? null : reason,
      Math.floor(Date.now() / 1000));
  }

  async nextPending(mpId: string): Promise<ArticleIdentity | undefined> {
    if (!this.supported) return undefined;
    await this.ensureTable();
    const rows = await this.db.$queryRawUnsafe<LinkRecord[]>(
      'SELECT l.article_id,l.mp_id,l.title,l.publish_time FROM article_original_links l ' +
      'JOIN articles a ON a.id=l.article_id AND a.mp_id=l.mp_id AND a.title=l.title AND a.publish_time=l.publish_time ' +
      'WHERE l.mp_id=? AND l.url IS NULL AND l.reason=? ORDER BY l.updated_at,l.article_id LIMIT 1',
      mpId, 'pending',
    );
    const row = rows[0];
    return row ? { id: row.article_id, mpId: row.mp_id, title: row.title, publishTime: Number(row.publish_time) } : undefined;
  }

  async returnToQueue(article: ArticleIdentity) {
    if (!this.supported) return;
    await this.ensureTable();
    await this.db.$executeRawUnsafe(
      'UPDATE article_original_links SET reason=? WHERE article_id=? AND mp_id=? AND title=? AND publish_time=? AND url IS NULL AND reason=?',
      'pending', article.id, article.mpId, article.title, article.publishTime, 'in-progress',
    );
  }

  describe(article: ArticleIdentity, entry?: { url: string | null; reason: string | null }) {
    if (!isWeReadReference(article.id) && !entry?.url) return { originalUrl: null, originalLinkStatus: null, originalLinkCanResolve: false };
    return {
      originalUrl: entry?.url ?? null,
      originalLinkCanResolve: !entry?.url && !originalLinksPaused(),
      originalLinkStatus: entry?.url ? null : linkReasons[(originalLinksPaused() && (!entry?.reason || entry.reason === 'pending')) ? 'paused' : entry?.reason || 'pending'] ?? linkReasons.pending,
    };
  }
}

