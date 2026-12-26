export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const unauthenticated = (msg = 'Nejsi přihlášený.', details?: Record<string, unknown>) =>
  new ApiError(401, 'unauthenticated', msg, details);
export const forbidden = (msg = 'K této akci nemáš oprávnění.') => new ApiError(403, 'forbidden', msg);
export const notFound = (msg = 'Položka neexistuje nebo k ní nemáš přístup.') => new ApiError(404, 'not_found', msg);
export const invalid = (msg: string, details?: Record<string, unknown>) =>
  new ApiError(422, 'validation_failed', msg, details);
