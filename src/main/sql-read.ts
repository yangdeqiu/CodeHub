import { Parser as MysqlParser } from 'node-sql-parser/build/mysql'
import { Parser as PostgresParser } from 'node-sql-parser/build/postgresql'
import { sqlReadLimits } from '../shared/tools'
import type { SqlReadQuery } from '../shared/tools'
import { SqlReadRejected } from './errors'

export const SQL_READ_ROWS = sqlReadLimits.rows
const parsers = { mysql: new MysqlParser(), postgres: new PostgresParser() }
const selectKeys = new Set([
  'type', 'with', 'options', 'distinct', 'columns', 'into', 'from', 'where', 'groupby', 'having',
  'orderby', 'limit', 'window', 'locking_read', 'collate', 'loc', 'parentheses',
])
const sourceKeys = new Set(['db', 'table', 'expr', 'as', 'prefix', 'join', 'on', 'using', 'loc'])
const expressions = new Set([
  'expr', 'default', 'column_ref', 'expr_list', 'number', 'bigint', 'single_quote_string', 'bool', 'null',
  'star', 'binary_expr', 'unary_expr', 'case', 'when', 'else', 'aggr_func', 'function', 'cast', 'var', 'origin',
])
const operators = new Set([
  '+', '-', '*', '/', '%', 'DIV', 'MOD', '||', '&', '|', '^', '<<', '>>', '~', '!',
  '=', '<>', '!=', '<', '<=', '>', '>=', '<=>', 'IS', 'IS NOT', 'IS DISTINCT FROM', 'IS NOT DISTINCT FROM',
  'IN', 'NOT IN', 'BETWEEN', 'NOT BETWEEN', 'LIKE', 'NOT LIKE', 'ILIKE', 'NOT ILIKE',
  'AND', 'OR', 'XOR', 'NOT', 'EXISTS', 'NOT EXISTS', '->', '->>',
])
const commonFunctions = new Set([
  'count', 'sum', 'avg', 'min', 'max', 'coalesce', 'nullif', 'abs', 'ceil', 'ceiling', 'floor', 'round',
  'lower', 'upper', 'length', 'char_length', 'octet_length', 'left', 'right', 'substring', 'substr', 'trim',
  'concat', 'replace', 'greatest', 'least', 'exists', 'date', 'extract', 'current_date', 'current_timestamp', 'now',
])
const postgresFunctions = new Set([
  'pg_total_relation_size', 'pg_table_size', 'pg_relation_size', 'pg_indexes_size', 'pg_size_pretty',
  'current_database', 'date_trunc', 'to_char',
])
const mysqlFunctions = new Set(['database', 'if', 'ifnull', 'date_format', 'date_add', 'date_sub', 'datediff'])
const castTypes = new Set([
  'TEXT', 'CHAR', 'VARCHAR', 'CHARACTER', 'CHARACTER VARYING', 'SIGNED', 'UNSIGNED', 'BINARY', 'REAL',
  'SMALLINT', 'INT', 'INTEGER', 'BIGINT', 'NUMERIC', 'DECIMAL', 'FLOAT', 'DOUBLE', 'DOUBLE PRECISION',
  'DATE', 'TIME', 'TIMESTAMP', 'DATETIME', 'BOOLEAN', 'BOOL', 'REGCLASS', 'OID',
])
const informationSchema = new Set(['tables', 'columns'])
const postgresCatalog = new Set(['pg_class', 'pg_namespace', 'pg_attribute', 'pg_type', 'pg_tables', 'pg_stat_user_tables'])
const simpleIdentifier = /^[a-z_][a-z0-9_]*$/u

type SqlConfig = { kind: keyof typeof parsers; database: string }
type Node = Record<string, unknown>
type Replacement = { start: number; end: number; text: string }

function object(value: unknown): Node | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Node : undefined
}

function reject(): never {
  throw new SqlReadRejected('sql-validation', '仅支持单条只读 SELECT 查询，请核对 SQL 语法、表范围和函数')
}

function name(value: unknown): string | undefined {
  const label = object(value)?.value
  return typeof label === 'string' ? label : undefined
}

function literalInteger(value: unknown): number | undefined {
  const node = object(value)
  const number = node?.value
  return node?.type === 'number' && typeof number === 'number' && Number.isSafeInteger(number) && number >= 0
    ? number : undefined
}

function offset(value: unknown, edge: 'start' | 'end'): number | undefined {
  const location = object(object(value)?.loc)
  const position = object(location?.[edge])?.offset
  return typeof position === 'number' ? position : undefined
}

export function prepareReadSql(config: SqlConfig, query: SqlReadQuery): { text: string; values: SqlReadQuery['params'] } {
  const sql = query.sql.trim().replace(/;$/u, '').trimEnd()
  // 字符串参数走绑定。拒绝注释与转义，避免解析器和服务器在不同 SQL 模式下读成不同语句。
  if (!/^(SELECT|WITH)\b/iu.test(sql) || /[;\\#\u0000-\u0008\u000b\u000c\u000e-\u001f]|--|\/\*/u.test(sql)
    || (config.kind === 'mysql' && sql.includes('"'))) reject()

  let ast: unknown
  try {
    ast = parsers[config.kind].astify(sql, { parseOptions: { includeLocations: true } })
  } catch {
    reject()
  }
  const select = object(ast)
  if (select?.type !== 'select') reject()

  const mysql = config.kind === 'mysql'
  const positions = new Set<number>()
  let placeholders = 0
  const replacements = new Map<number, Replacement>()

  function checkRelation(value: unknown, ctes: ReadonlySet<string>): void {
    const relation = object(value)
    if (!relation || Object.keys(relation).some(key => !sourceKeys.has(key)) || relation.prefix) reject()
    if (typeof relation.table === 'string') {
      const db = relation.db
      if (typeof db !== 'string' && db !== null) reject()
      const schema = db?.toLowerCase()
      const table = relation.table.toLowerCase()
      if (schema === 'information_schema') {
        if (!informationSchema.has(table)) reject()
        if (mysql) {
          const start = offset(relation, 'start')
          const end = offset(relation, 'end')
          const alias = relation.as ?? relation.table
          const identifier = '(?:\x60[A-Za-z_][A-Za-z0-9_]*\x60|[A-Za-z_][A-Za-z0-9_]*)'
          const metadataSource = new RegExp(
            '^(?:\\x60information_schema\\x60|information_schema)\\s*\\.\\s*(?:\\x60' + table + '\\x60|' + table
            + ')(?:\\s+(?:AS\\s+)?' + identifier + ')?\\s*$', 'iu',
          )
          if (typeof start !== 'number' || typeof end !== 'number' || typeof alias !== 'string'
            || !simpleIdentifier.test(alias.toLowerCase()) || !metadataSource.test(sql.slice(start, end))) reject()
          // 默认库不会缩小 information_schema 的范围。派生表固定按资产连接的库过滤。
          const scoped = '(SELECT * FROM information_schema.' + table
            + ' WHERE CAST(table_schema AS BINARY) = CAST(DATABASE() AS BINARY)) AS `' + alias + '` '
          replacements.set(start, { start, end, text: scoped })
        }
      } else if (mysql) {
        if (db !== null && db !== config.database) reject()
      } else if (db === null) {
        if (!ctes.has(relation.table) && !postgresCatalog.has(table)) reject()
      } else if (schema === 'pg_catalog' ? !postgresCatalog.has(table) : schema?.startsWith('pg_')) {
        reject()
      }
    } else {
      const subquery = object(relation.expr)
      if (object(subquery?.ast)?.type !== 'select' || relation.db !== undefined) reject()
      visit(subquery, ctes)
    }
    visit(relation.on, ctes)
    visit(relation.using, ctes)
  }

  function visitSelect(node: Node, inherited: ReadonlySet<string>): void {
    if (node._next && typeof node.set_op === 'string') {
      throw new SqlReadRejected('unsupported-set-operation', '仅支持单条只读 SELECT 查询，当前工具暂不支持 UNION 等集合运算')
    }
    if (Object.keys(node).some(key => !selectKeys.has(key)) || node.options || node.locking_read || node.window
      || object(node.into)?.position !== null || (node.from !== null && !Array.isArray(node.from))) reject()
    const ctes = new Set(inherited)
    if (Array.isArray(node.with)) {
      for (const raw of node.with) {
        const cte = object(raw)
        const label = name(cte?.name)
        if (!cte || cte.recursive || !label || !simpleIdentifier.test(label) || !object(cte.stmt)) reject()
        visit(cte.stmt, ctes)
        ctes.add(label)
      }
    } else if (node.with !== null) reject()

    if (Array.isArray(node.from)) for (const relation of node.from) checkRelation(relation, ctes)
    for (const [key, value] of Object.entries(node)) {
      if (key !== 'loc' && key !== 'with' && key !== 'from') visit(value, ctes)
    }
  }

  function visit(value: unknown, ctes: ReadonlySet<string>): void {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, ctes)
      return
    }
    const node = object(value)
    if (!node) return
    if (node.ast) {
      // MySQL 的子查询包装对象会重复展开同一棵语法树，只处理 ast 本体。
      if (object(node.ast)?.type !== 'select') reject()
      visit(node.ast, ctes)
      return
    }
    if (node.type === 'select') {
      visitSelect(node, ctes)
      return
    }
    if (typeof node.type === 'string' && !expressions.has(node.type) && !['ASC', 'DESC', 'DISTINCT'].includes(node.type)) reject()
    if (typeof node.operator === 'string' && !operators.has(node.operator.toUpperCase())) reject()
    if (node.type === 'function' || node.type === 'aggr_func') {
      const fn = object(node.name)
      const parts = fn?.name
      const label = typeof node.name === 'string' ? node.name : Array.isArray(parts) && parts.length === 1 ? name(parts[0]) : undefined
      const normalized = label?.toLowerCase()
      if (!normalized || (fn?.schema && (mysql || name(fn.schema) !== 'pg_catalog'))
        || (fn && Object.keys(fn).some(key => key !== 'name' && key !== 'schema'))
        || (!commonFunctions.has(normalized) && !(mysql ? mysqlFunctions : postgresFunctions).has(normalized))) reject()
      if (mysql) {
        const start = offset(node, 'start')
        const keyword = ['exists', 'current_date', 'current_timestamp'].includes(normalized)
        const token = keyword ? normalized : normalized + '('
        // 带空格或限定符的同名调用可能由服务器解析为存储函数。
        if (start === undefined || sql.slice(start, start + token.length).toLowerCase() !== token) reject()
      }
    }
    if (node.type === 'cast') {
      const target = Array.isArray(node.target) && node.target.length === 1 ? object(node.target[0]) : undefined
      if (!target || typeof target.dataType !== 'string' || !castTypes.has(target.dataType.toUpperCase())
        || Object.keys(target).some(key => !['dataType', 'length', 'scale', 'suffix', 'parentheses'].includes(key))
        || (Array.isArray(target.suffix) && target.suffix.length)) reject()
    }
    if (node.type === 'var') {
      if (mysql || node.prefix !== '$' || typeof node.name !== 'number' || !Number.isSafeInteger(node.name)
        || node.name < 1 || node.name > query.params.length || !Array.isArray(node.members) || node.members.length) reject()
      positions.add(node.name)
    }
    if (node.type === 'origin') {
      if (!mysql || node.value !== '?') reject()
      placeholders += 1
    }
    for (const [key, child] of Object.entries(node)) {
      if (key !== 'loc' && (key !== 'name' || (node.type !== 'function' && node.type !== 'aggr_func'))) visit(child, ctes)
    }
  }

  visitSelect(select, new Set())
  if ((mysql ? placeholders : positions.size) !== query.params.length) {
    throw new SqlReadRejected('sql-validation', 'SQL 占位符与绑定参数不匹配')
  }

  const limit = object(select.limit)
  const values = limit?.value
  let needsLimit = true
  if (Array.isArray(values) && values.length) {
    const offsetOnly = !mysql && limit?.seperator === 'offset' && values.length === 1
    if (values.length > 2 || values.some(value => literalInteger(value) === undefined)) reject()
    if (!offsetOnly) {
      const count = literalInteger(values[limit?.seperator === ',' ? 1 : 0])
      if (count === undefined || count > SQL_READ_ROWS) throw new SqlReadRejected('query-limit', `LIMIT 最多允许 ${SQL_READ_ROWS} 行`)
      needsLimit = false
    }
  }
  let text = sql
  for (const replacement of [...replacements.values()].sort((a, b) => b.start - a.start)) {
    text = text.slice(0, replacement.start) + replacement.text + text.slice(replacement.end)
  }
  return { text: needsLimit ? `${text} LIMIT ${SQL_READ_ROWS + 1}` : text, values: query.params }
}
