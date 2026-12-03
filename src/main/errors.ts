import { ZodError } from 'zod'

export class OperationError extends Error {}

export class SqlReadRejected extends OperationError {
  constructor(readonly reason: 'sql-validation' | 'unsupported-set-operation' | 'query-limit', message: string) {
    super(message)
  }
}

export function publicMessage(error: unknown, fallback: string): string {
  if (error instanceof OperationError) return error.message
  if (error instanceof ZodError) {
    const field = error.issues[0]?.path.join('.')
    return field ? `请检查输入项 ${field}` : '输入格式无效'
  }
  return fallback
}
