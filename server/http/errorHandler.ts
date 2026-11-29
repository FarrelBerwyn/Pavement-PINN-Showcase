/**
 * Last-resort error handler (Express error middleware, four arguments). Anything that reaches it
 * gets a JSON answer with a fixed message: no stack trace, no error text, no file paths. Express's
 * own default handler would answer an HTML page that, outside production, includes the stack.
 *
 * Client mistakes raised by body parsing (bad JSON 400, body too large 413, compressed body 415)
 * keep their status; everything else is 500, with the details only in the server log.
 */
import type { ErrorRequestHandler } from 'express';
import { INTERNAL_MESSAGE } from './asyncRoute';

const CLIENT_ERRORS: Record<number, { code: string; message: string }> = {
  400: { code: 'BAD_REQUEST', message: 'The request could not be read.' },
  413: { code: 'PAYLOAD_TOO_LARGE', message: 'The request body is too large.' },
  415: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'The request body encoding is not supported.' }
};

export const jsonErrorHandler: ErrorRequestHandler = (error, req, res, next) => {
  // Part of an answer already left: let Express close the connection.
  if (res.headersSent) return next(error);
  const status = Number((error as { status?: unknown; statusCode?: unknown } | null)?.status ?? (error as { statusCode?: unknown } | null)?.statusCode);
  const exposed = (error as { expose?: unknown } | null)?.expose === true;
  if (exposed && Number.isInteger(status) && status >= 400 && status < 500) {
    res.status(status).json({ success: false, error: CLIENT_ERRORS[status] ?? { code: 'BAD_REQUEST', message: 'The request was not accepted.' } });
    return;
  }
  console.error(`[${req.method} ${req.path}] unhandled error:`, error);
  res.status(500).json({ success: false, error: { code: 'INTERNAL', message: INTERNAL_MESSAGE } });
};
