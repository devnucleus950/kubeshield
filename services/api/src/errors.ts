// One error shape for every failure: { error: { code, message, request_id? } }.
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/** A short, data-free description of an error for logs: class and SQLSTATE code only. */
export function errorNote(err: unknown): string {
  const e = err as { name?: string; code?: string };
  return `${e?.name ?? 'Error'}${typeof e?.code === 'string' ? ` ${e.code}` : ''}`.slice(0, 200);
}
