import { z } from 'zod'

const databaseSubjects = /^(?:|我|我?当前(?:选中的?)?(?:数据库|库)?|所选(?:的)?(?:数据库|库)|已选(?:数据库|库)|(?:这个|本|该)?(?:数据库|库))(?:中|里)?$/u
const schemaSubject = /^(?:(?:schema\s+)?([a-z_][\w$]*)\s*(?:schema\s*)?(?:中|里|下)|schema\s+([a-z_][\w$]*))$/iu

export type TableCountRequest = { schema: string | null }

export function tableCountRequest(prompt: string): TableCountRequest | undefined {
  const text = prompt.trim().replace(/^请(?:帮我)?\s*/u, '').replace(/[\s?!？。！]+$/u, '')
  const subject = /^(.*?)(?:有|共有)\s*多少\s*(?:个|张)?\s*(?:数据)?表$/u.exec(text)?.[1]?.trim()
  if (subject === undefined) return
  if (databaseSubjects.test(subject)) return { schema: null }
  const scoped = schemaSubject.exec(subject)
  const schema = scoped?.[1] ?? scoped?.[2]
  if (schema && schema.length <= 63 && !/^(?:pg_|information_schema$)/iu.test(schema)) return { schema }
}

const sql = [
  'SELECT COUNT(*) AS table_count',
  'FROM pg_catalog.pg_class AS c',
  'JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace',
  'JOIN information_schema.tables AS t ON t.table_schema = n.nspname AND t.table_name = c.relname',
  "WHERE t.table_type = 'BASE TABLE' AND c.relkind IN ('r', 'p') AND c.relispartition = FALSE",
  "AND c.relpersistence <> 't' AND n.nspname <> 'information_schema' AND LEFT(n.nspname, 3) <> 'pg_'",
].join(' ')

export function tableCountQuery(assetId: string, { schema }: TableCountRequest) {
  return { assetId, sql: schema ? sql + ' AND n.nspname = $1' : sql, params: schema ? [schema] : [] }
}

export const tableCountResult = z.object({
  columns: z.tuple([z.literal('table_count')]),
  rows: z.tuple([z.tuple([z.union([z.string().regex(/^\d+$/u), z.number().int().nonnegative()])])]),
  truncated: z.literal(false),
})
