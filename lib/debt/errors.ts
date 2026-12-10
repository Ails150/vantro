// lib/debt/errors.ts
//
// A refusal the routes turn into an HTTP status with a plain message. Thrown by
// lib/debt/issue.ts when a pack cannot be issued without a placeholder in it.

export class DebtPackError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = "DebtPackError"
    this.status = status
  }
}

export function isDebtPackError(e: unknown): e is DebtPackError {
  return e instanceof DebtPackError
}
