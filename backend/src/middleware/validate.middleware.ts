import { Request, Response, NextFunction } from 'express'
import { ZodSchema } from 'zod'
import { ValidationError } from '@utils/errors'

export function validate(schema: ZodSchema) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.body)
    if (!result.success) {
      // Zod 4: `.issues` (the old `.errors` alias was removed and crashed → 500)
      const message = result.error.issues
        .map(e => `${e.path.join('.')}: ${e.message}`)
        .join(', ')
      return next(new ValidationError(message))
    }
    req.body = result.data
    next()
  }
}