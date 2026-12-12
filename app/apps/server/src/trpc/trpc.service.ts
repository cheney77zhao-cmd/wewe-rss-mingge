import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConfigurationType } from '@server/configuration';
import { defaultCount, statusMap } from '@server/constants';
import { PrismaService } from '@server/prisma/prisma.service';
import { TRPCError, initTRPC } from '@trpc/server';
import Axios, { AxiosInstance } from 'axios';
import dayjs from 'dayjs';
import { OriginalLinks, officialArticleUrl, originalLinksPaused, linkReasons } from '../feeds/original-links';
import type { ArticleIdentity } from '../feeds/original-links';
import { LRUCache } from 'lru-cache';
import { isWeReadReference } from '../feeds/article-url';
import timezone from 'dayjs/plugin/timezone';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);
dayjs.extend(timezone);

/**
 * 读书账号每日小黑屋
 */
const blockedAccountsMap = new Map<string, string[]>();

export function isReadingStop(error: unknown): boolean {
  return error instanceof TRPCError &&
    ['UNAUTHORIZED', 'FORBIDDEN', 'TOO_MANY_REQUESTS', 'CONFLICT'].includes(error.code);
}

function readingStop(status?: number): TRPCError | undefined {
  switch (status) {
    case 401: return new TRPCError({ code: 'UNAUTHORIZED', message: '微信读书登录状态已失效，已停止读取' });
    case 403:
    case 422: return new TRPCError({ code: 'FORBIDDEN', message: '微信读书访问受限或要求验证，已停止读取' });
    case 409: return new TRPCError({ code: 'CONFLICT', message: '中转正在处理另一项读取，请稍后重试' });
    case 429: return new TRPCError({ code: 'TOO_MANY_REQUESTS', message: '微信读书请求已暂停' });
    default: return undefined;
  }
}

@Injectable()
export class TrpcService {
  trpc = initTRPC.create();
  publicProcedure = this.trpc.procedure;
  protectedProcedure = this.trpc.procedure.use(({ ctx, next }) => {
    const errorMsg = (ctx as any).errorMsg;
    if (errorMsg) {
      throw new TRPCError({ code: 'UNAUTHORIZED', message: errorMsg });
    }
    return next({ ctx });
  });
  router = this.trpc.router;
  mergeRouters = this.trpc.mergeRouters;
  request: AxiosInstance;
  updateDelayTime = 60;

  private readonly logger = new Logger(this.constructor.name);

  constructor(
    private readonly prismaService: PrismaService,
    private readonly configService: ConfigService,
  ) {
    const { url } =
      this.configService.get<ConfigurationType['platform']>('platform')!;
    this.updateDelayTime =
      this.configService.get<ConfigurationType['feed']>(
        'feed',
      )!.updateDelayTime;

    this.request = Axios.create({ baseURL: url, timeout: 15 * 1e3 });

    this.request.interceptors.response.use(
      (response) => {
        return response;
      },
      async (error) => {
        this.logger.log('Platform request failed', {status: error.response?.status, code: error.response?.data?.code});
        const errMsg = error.response?.data?.message || '';

        const id = (error.config.headers as any).xid;
        if (errMsg.includes('WeReadError401')) {
          // 账号失效
          await this.prismaService.account.update({
            where: { id },
            data: { status: statusMap.INVALID },
          });
          this.logger.error(`账号（${id}）登录失效，已禁用`);
        } else if (errMsg.includes('WeReadError429')) {
          //TODO 处理请求频繁
          this.logger.error(`账号（${id}）请求频繁，打入小黑屋`);
        }

        const today = this.getTodayDate();

        const blockedAccounts = blockedAccountsMap.get(today);

        if (Array.isArray(blockedAccounts)) {
          if (id) {
            blockedAccounts.push(id);
          }
          blockedAccountsMap.set(today, blockedAccounts);
        } else if (errMsg.includes('WeReadError400')) {
          this.logger.error(`账号（${id}）处理请求参数出错`);
          this.logger.error('WeReadError400: ', errMsg);
          // 10s 后重试
          await new Promise((resolve) => setTimeout(resolve, 10 * 1e3));
        } else {
          this.logger.error("Can't handle this error: ", errMsg);
        }

        return Promise.reject(error);
      },
    );
  }

  removeBlockedAccount = (vid: string) => {
    const today = this.getTodayDate();

    const blockedAccounts = blockedAccountsMap.get(today);
    if (Array.isArray(blockedAccounts)) {
      const newBlockedAccounts = blockedAccounts.filter((id) => id !== vid);
      blockedAccountsMap.set(today, newBlockedAccounts);
    }
  };

  private getTodayDate() {
    return dayjs.tz(new Date(), 'Asia/Shanghai').format('YYYY-MM-DD');
  }

  getBlockedAccountIds() {
    const today = this.getTodayDate();
    const disabledAccounts = blockedAccountsMap.get(today) || [];
    this.logger.debug('disabledAccounts: ', disabledAccounts);
    return disabledAccounts.filter(Boolean);
  }

  private async getAvailableAccount() {
    const disabledAccounts = this.getBlockedAccountIds();
    const account = await this.prismaService.account.findMany({
      where: {
        status: statusMap.ENABLE,
        NOT: {
          id: { in: disabledAccounts },
        },
      },
      orderBy: { id: 'asc' },
      take: 1,
    });

    if (!account || account.length === 0) {
      throw new Error('暂无可用读书账号!');
    }

    return account[0];
  }

  private nextLinkResolution = 0;
  private resolvingLink?: { articleId: string; result: Promise<string> };
  private readonly legacyOriginals = new LRUCache<string, string>({ max: 5000 });

  private async getOriginalArticleUrl(mpId: string, id: string, selected?: Awaited<ReturnType<TrpcService['getAvailableAccount']>>): Promise<string> {
    if (originalLinksPaused()) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: linkReasons.paused });
    const account = selected ?? await this.getAvailableAccount();
    // A link lookup must not rotate accounts or retry around an upstream pause.
    // Use a separate request to avoid the legacy list-error interceptor/logging.
    const response = await Axios.get<{ url: string }>(
      `${this.request.defaults.baseURL}/api/v2/platform/mps/${encodeURIComponent(mpId)}/article-url`,
      {
        params: { id }, timeout: 90000, maxRedirects: 0,
        headers: { xid: account.id, Authorization: `Bearer ${account.token}`, 'X-WeWe-Read-Mode': 'strict' },
      },
    );
    return response.data.url;
  }

  async resolveOriginalLink(
    article: ArticleIdentity,
    selected?: Awaited<ReturnType<TrpcService['getAvailableAccount']>>,
  ): Promise<string> {
    const links = new OriginalLinks(this.prismaService);
    const legacyKey = JSON.stringify([article.id, article.mpId, article.title, article.publishTime]);
    const entry = (await links.read([article])).get(article.id);
    const cached = entry?.url ?? this.legacyOriginals.get(legacyKey);
    if (cached) return cached;
    if (originalLinksPaused()) {
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: linkReasons.paused });
    }
    if (this.resolvingLink?.articleId === article.id) return this.resolvingLink.result;
    if (this.resolvingLink || Date.now() < this.nextLinkResolution) {
      throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: '原文解析有频次限制，请稍后再试' });
    }

    const result = this.resolveUncachedLink(article, selected, links, legacyKey);
    this.resolvingLink = { articleId: article.id, result };
    try {
      return await result;
    } finally {
      this.resolvingLink = undefined;
    }
  }

  private async resolveUncachedLink(
    article: ArticleIdentity,
    selected: Awaited<ReturnType<TrpcService['getAvailableAccount']>> | undefined,
    links: OriginalLinks,
    legacyKey: string,
  ) {
    let delay = Math.max(60, this.updateDelayTime);
    await links.save(article, 'weread', null, 'in-progress');
    try {
      const raw = await this.getOriginalArticleUrl(article.mpId, article.id, selected);
      const url = officialArticleUrl(raw, article, 'weread');
      if (!url) {
        await links.save(article, 'weread', null, 'ARTICLE_ACCOUNT_UNVERIFIED');
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: linkReasons.ARTICLE_ACCOUNT_UNVERIFIED });
      }
      await links.save(article, 'weread', url);
      if (!links.supported) this.legacyOriginals.set(legacyKey, url);
      return url;
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      const status = Axios.isAxiosError(error) ? error.response?.status : undefined;
      const code = Axios.isAxiosError(error) ? error.response?.data?.code : undefined;
      const stop = readingStop(status);
      if (status === 409) {
        await links.returnToQueue(article);
        throw stop!;
      }
      const blocked = Boolean(stop);
      if (blocked) delay = Math.max(delay, 300);
      const reason = status === 429 ? 'limited' : blocked ? 'verification' :
        typeof code === 'string' && Object.prototype.hasOwnProperty.call(linkReasons, code) ? code : 'failed';
      await links.save(article, 'weread', null, reason);
      throw stop ?? new TRPCError({ code: 'PRECONDITION_FAILED', message: linkReasons[reason] });
    } finally {
      this.nextLinkResolution = Date.now() + delay * 1000;
    }
  }

  async getMpArticles(
    mpId: string,
    page = 1,
    onAccount?: (account: Awaited<ReturnType<TrpcService['getAvailableAccount']>>) => void,
  ) {
    if (originalLinksPaused()) throw readingStop(429);
    const account = await this.getAvailableAccount();
    try {
      const response = await Axios.get<{
        id: string; title: string; picUrl: string; publishTime: number; originalUrl?: string;
      }[]>(`${this.request.defaults.baseURL}/api/v2/platform/mps/${encodeURIComponent(mpId)}/articles`, {
        params: { page }, timeout: 90000, maxRedirects: 0,
        headers: { xid: account.id, Authorization: `Bearer ${account.token}`, 'X-WeWe-Read-Mode': 'strict' },
      });
      if (!Array.isArray(response.data)) throw new Error('Unexpected subscription response');
      onAccount?.(account);
      return response.data;
    } catch (error) {
      const status = Axios.isAxiosError(error) ? error.response?.status : undefined;
      this.logger.warn('Subscription request failed: ' + (status ?? 'connection error'));
      throw readingStop(status) ?? new TRPCError({ code: 'PRECONDITION_FAILED', message: '订阅列表暂未取得' });
    }
  }

  async refreshMpArticlesAndUpdateFeed(mpId: string, page = 1) {
    let selectedAccount: Awaited<ReturnType<TrpcService['getAvailableAccount']>> | undefined;
    const articles = await this.getMpArticles(mpId, page, account => { selectedAccount = account; });
    const links = new OriginalLinks(this.prismaService);

    if (articles.length > 0) {
      let results;
      const { type } =
        this.configService.get<ConfigurationType['database']>('database')!;
      if (type === 'sqlite') {
        // An article can arrive with a legacy short ID or a WeRead ID.
        // Match only complete identity metadata; never merge by title alone.
        results = await this.prismaService.$transaction(async (tx) => {
          const saved: { article: { id: string; mpId: string; title: string; publishTime: number }; originalUrl?: string }[] = [];
          for (const { id, picUrl, publishTime, title, originalUrl } of articles) {
            const exact = await tx.article.findUnique({ where: { id }, select: { id: true, mpId: true } });
            if (exact && exact.mpId !== mpId) continue;
            const same = publishTime > 0 && title
              ? await tx.article.findFirst({ where: { mpId, title, publishTime, picUrl } })
              : null;
            const article = await tx.article.upsert({
              where: { id: exact?.id ?? same?.id ?? id },
              create: { id, mpId, picUrl, publishTime, title },
              update: { publishTime, title, picUrl },
            });
            // Metadata matching alone is insufficient to transfer an original URL.
            saved.push({ article, originalUrl: article.id === id ? originalUrl : undefined });
          }
          return saved;
        });
        for (const { article, originalUrl } of results) {
          if (officialArticleUrl(originalUrl, article, 'subscription')) {
            await links.save(article, 'subscription', originalUrl);
          } else if (isWeReadReference(article.id)) {
            await links.save(article, 'weread', null, 'pending');
          }
        }
        // Use the existing first-page refresh budget to drain one durable item from any page of this feed.
        if (page === 1 && selectedAccount && !originalLinksPaused() &&
            !this.resolvingLink && Date.now() >= this.nextLinkResolution) {
          const target = await links.nextPending(mpId);
          if (target) {
            try {
              await this.resolveOriginalLink(target, selectedAccount);
            } catch (error) {
              if (!(error instanceof TRPCError) || isReadingStop(error)) throw error;
            }
          }
        }
      } else {
        results = await (this.prismaService.article as any).createMany({
          data: articles.map(({ id, picUrl, publishTime, title }) => ({
            id,
            mpId,
            picUrl,
            publishTime,
            title,
          })),
          skipDuplicates: true,
        });
      }

      this.logger.debug('Subscription refresh received ' + articles.length + ' articles');
    }

    // 如果文章数量小于 defaultCount，则认为没有更多历史文章
    const hasHistory = articles.length < defaultCount ? 0 : 1;

    await this.prismaService.feed.update({
      where: { id: mpId },
      data: {
        syncTime: Math.floor(Date.now() / 1e3),
        hasHistory,
      },
    });

    return { hasHistory };
  }

  inProgressHistoryMp = {
    id: '',
    page: 1,
  };

  async getHistoryMpArticles(mpId: string) {
    if (this.inProgressHistoryMp.id === mpId) {
      this.logger.log(`getHistoryMpArticles(${mpId}) is running`);
      return;
    }

    this.inProgressHistoryMp = {
      id: mpId,
      page: 1,
    };

    if (!this.inProgressHistoryMp.id) {
      return;
    }

    try {
      const feed = await this.prismaService.feed.findFirstOrThrow({
        where: {
          id: mpId,
        },
      });

      // 如果完整同步过历史文章，则直接返回
      if (feed.hasHistory === 0) {
        this.logger.log(`getHistoryMpArticles(${mpId}) has no history`);
        return;
      }

      const total = await this.prismaService.article.count({
        where: {
          mpId,
        },
      });
      this.inProgressHistoryMp.page = Math.ceil(total / defaultCount);

      // 最多尝试一千次
      let i = 1e3;
      while (i-- > 0) {
        if (this.inProgressHistoryMp.id !== mpId) {
          this.logger.log(
            `getHistoryMpArticles(${mpId}) is not running, break`,
          );
          break;
        }
        const { hasHistory } = await this.refreshMpArticlesAndUpdateFeed(
          mpId,
          this.inProgressHistoryMp.page,
        );
        if (hasHistory < 1) {
          this.logger.log(
            `getHistoryMpArticles(${mpId}) has no history, break`,
          );
          break;
        }
        this.inProgressHistoryMp.page++;

        await new Promise((resolve) =>
          setTimeout(resolve, this.updateDelayTime * 1e3),
        );
      }
    } finally {
      this.inProgressHistoryMp = {
        id: '',
        page: 1,
      };
    }
  }

  isRefreshAllMpArticlesRunning = false;

  async refreshAllMpArticlesAndUpdateFeed() {
    if (this.isRefreshAllMpArticlesRunning) {
      this.logger.log('refreshAllMpArticlesAndUpdateFeed is running');
      return;
    }
    const mps = await this.prismaService.feed.findMany();
    this.isRefreshAllMpArticlesRunning = true;
    try {
      for (const { id } of mps) {
        await this.refreshMpArticlesAndUpdateFeed(id);

        await new Promise((resolve) =>
          setTimeout(resolve, this.updateDelayTime * 1e3),
        );
      }
    } finally {
      this.isRefreshAllMpArticlesRunning = false;
    }
  }

  async getMpInfo(url: string) {
    url = url.trim();
    const account = await this.getAvailableAccount();

    return this.request
      .post<
        {
          id: string;
          cover: string;
          name: string;
          intro: string;
          updateTime: number;
        }[]
      >(
        `/api/v2/platform/wxs2mp`,
        { url },
        {
          headers: {
            xid: account.id,
            Authorization: `Bearer ${account.token}`,
          },
        },
      )
      .then((res) => res.data);
  }

  async createLoginUrl() {
    return this.request
      .get<{
        uuid: string;
        scanUrl: string;
      }>(`/api/v2/login/platform`)
      .then((res) => res.data);
  }

  async getLoginResult(id: string) {
    return this.request
      .get<{
        message: string;
        vid?: number;
        token?: string;
        username?: string;
      }>(`/api/v2/login/platform/${id}`, { timeout: 120 * 1e3 })
      .then((res) => res.data);
  }
}
