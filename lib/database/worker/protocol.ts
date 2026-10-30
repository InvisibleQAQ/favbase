import { z } from 'zod';

const idSchema = z.number().int().positive();

const startSchema = z.object({ type: z.literal('start'), preferIdb: z.boolean() });

const openPhaseSchema = z.enum(['lock', 'storage', 'copy', 'open', 'migrate', 'verify', 'marker']);

// No `channel` / `protocolVersion`: both ends always come from the same build.
// `sql` has no length cap (bulk INSERT), and `params` elements stay as they are
// because `Date` crosses a structured clone intact.
const requestSchema = z.discriminatedUnion('op', [
  z.object({
    id: idSchema,
    op: z.literal('query'),
    sql: z.string(),
    params: z.array(z.unknown()).optional(),
    rowMode: z.enum(['array', 'object']).optional(),
  }),
  z.object({
    id: idSchema,
    op: z.literal('exec'),
    sql: z.string(),
  }),
]);

const resultSchema = z.object({
  rows: z.array(z.unknown()),
  fields: z.array(z.object({ name: z.string(), dataTypeID: z.number() })).optional(),
  affectedRows: z.number().optional(),
});

const messageSchema = z.union([
  z.object({ id: idSchema, ok: z.literal(true), data: resultSchema.nullable() }),
  z.object({ id: idSchema, ok: z.literal(false), error: z.string() }),
  z.object({ type: z.literal('ready') }),
  z.object({
    type: z.literal('open-failed'),
    phase: openPhaseSchema,
    fallback: z.boolean(),
    error: z.string(),
  }),
]);

export type PGliteWorkerStart = z.infer<typeof startSchema>;
export type PGliteOpenPhase = z.infer<typeof openPhaseSchema>;
export type PGliteWorkerRequest = z.infer<typeof requestSchema>;
export type PGliteWorkerMessage = z.infer<typeof messageSchema>;

export function decodePGliteWorkerStart(input: unknown): PGliteWorkerStart | null {
  const result = startSchema.safeParse(input);
  return result.success ? result.data : null;
}

export function decodePGliteWorkerRequest(input: unknown): PGliteWorkerRequest | null {
  const result = requestSchema.safeParse(input);
  return result.success ? result.data : null;
}

export function encodePGliteWorkerRequest(
  input: PGliteWorkerRequest,
): PGliteWorkerRequest | null {
  return decodePGliteWorkerRequest(input);
}

export function decodePGliteWorkerMessage(input: unknown): PGliteWorkerMessage | null {
  const result = messageSchema.safeParse(input);
  return result.success ? result.data : null;
}
