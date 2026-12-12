import { All, Controller, Req, Res } from '@nestjs/common';
import { Request, Response } from 'express';
import { Readable } from 'stream';

@Controller('api/article-tasks')
export class ArticleTasksController {
  @All(['', '*'])
  async proxy(@Req() req: Request, @Res() res: Response) {
    if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ error: '不支持的请求方法' });
    const base = process.env.ARTICLE_TASKS_URL || 'http://article-tasks:8091';
    const url = new URL(req.originalUrl, base);
    // Only forward this fixed API namespace; credentials never enter URLs or logs.
    if (url.origin !== new URL(base).origin || !url.pathname.startsWith('/api/article-tasks')) return res.status(400).end();
    try {
      const upstream = await fetch(url, {
        method: req.method,
        headers: { Authorization: String(req.headers.authorization || ''), 'Content-Type': 'application/json' },
        body: req.method === 'POST' ? JSON.stringify(req.body || {}) : undefined,
        signal: AbortSignal.timeout(url.pathname.endsWith('/download') ? 120000 : 15000),
        redirect: 'error',
      });
      res.status(upstream.status);
      for (const key of ['content-type', 'content-length', 'content-disposition', 'cache-control']) {
        const value = upstream.headers.get(key);
        if (value) res.setHeader(key, value);
      }
      if (!upstream.body) return res.end();
      Readable.fromWeb(upstream.body as any).on('error', () => res.destroy()).pipe(res);
    } catch {
      if (!res.headersSent) res.status(503).json({ error: '文章任务服务暂不可用，请稍后刷新' });
    }
  }
}
