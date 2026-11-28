/**
 * Express 4 does not catch a rejected promise from an async handler: the request never gets an
 * answer and Node exits on the unhandled rejection, taking every other session with it. Wrap each
 * async handler so a failure answers 500 with a fixed message (details only in the server log).
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';

export const INTERNAL_MESSAGE = 'The server could not finish this request. Try again in a moment; if it keeps happening, contact the agency.';

export function asyncRoute(handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler {
  return (req, res, next) => {
    handler(req, res, next).catch((error: unknown) => {
      console.error(`[${req.method} ${req.path}] request failed:`, error);
      if (res.headersSent) { res.end(); return; }
      res.status(500).json({ success: false, error: { code: 'INTERNAL', message: INTERNAL_MESSAGE } });
    });
  };
}
