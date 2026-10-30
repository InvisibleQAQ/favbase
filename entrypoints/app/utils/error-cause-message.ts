/** Drizzle wraps driver failures as `Failed query: <sql>`; the real reason is on `cause`. */
export function errorCauseMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.cause instanceof Error ? err.cause.message : err.message;
}
