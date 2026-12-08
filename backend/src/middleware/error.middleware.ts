import { Request, Response, NextFunction } from 'express'
import { AppError } from '@utils/errors'
import { logger } from '@utils/logger'

export function errorMiddleware(
  err: Error,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: err.message,
      code:  err.code,
    })
    return
  }

  // Postgres "invalid input syntax" (e.g. a malformed UUID in the URL) → 404, not 500
  if ((err as any)?.code === '22P02') {
    res.status(404).json({ error: 'Resource not found', code: 'NOT_FOUND' })
    return
  }

  logger.error({ err, path: req.path }, 'Unhandled error')
  res.status(500).json({
    error: 'Internal server error',
    code:  'INTERNAL_ERROR',
  })
}