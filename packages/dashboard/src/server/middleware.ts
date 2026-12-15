import type { IncomingMessage, ServerResponse } from 'http';
import { validateDashboardOptions, type DashboardOptions } from '../config.js';
import { createApiRouter } from './api-router.js';
import { createContext } from './clients.js';
import { parseUrl } from './request-helpers.js';
import { serveStatic } from './static-server.js';

export type DashboardMiddleware = (
  req: IncomingMessage,
  res: ServerResponse,
  next?: () => void,
) => void;

export function createDashboard(
  options: DashboardOptions,
): DashboardMiddleware {
  const opts = validateDashboardOptions(options);

  const ctx = createContext(opts);

  const apiRouter = createApiRouter(ctx);

  return (req: IncomingMessage, res: ServerResponse, _next?: () => void) => {
    const { pathname, query } = parseUrl(req, opts.basePath);

    // Handle API routes
    apiRouter(req, res, pathname, query)
      .then((handled) => {
        if (!handled) {
          // Serve static files / SPA
          serveStatic(res, pathname, opts.basePath);
        }
      })
      /* v8 ignore start -- defensive: apiRouter catches all expected errors internally */
      .catch(() => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal server error' }));
      });
    /* v8 ignore stop */
  };
}
