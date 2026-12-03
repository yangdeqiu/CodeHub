import { z } from 'zod'
import { postgresTableRowsTool } from '../shared/tools'
import { MAX_RANK_RESULTS } from './postgres-ranking'

export const postgresRankTool = 'postgres_rank_tables'

const rankScope = z.object({
  schema: z.string().min(1).max(63).nullable(),
  top: z.number().int().min(1).max(MAX_RANK_RESULTS),
  tableScope: postgresTableRowsTool.inputSchema.shape.tableScope.optional(),
}).strict()

export const savedRankGoal = rankScope.extend({ assetId: z.uuid(), revision: z.number().int().positive() }).strict()
export type RankScope = z.infer<typeof rankScope>
export type SavedRankGoal = z.infer<typeof savedRankGoal>
export type RankHistory = { prompt: string; goal: unknown; sameAsset?: boolean }[]
type RankSelection = RankScope & { needsScopeConfirmation?: true }

const noRanking = /无需|不用|不要|别(?:查|统计|执行)|不必|仅说明|只(?:解释|给)|示例|脚本|怎么实现|(?:生成|编写|写|给我)\s*(?:一条\s*)?SQL|磁盘|字节|估算|估计|预估|索引大小|逻辑表|物理|父表|WHERE\b|筛选|去重|过滤|删除|更新|插入|\b(?:estimate|disk size|storage|physical|explain|script|do not run|show me the SQL)\b/iu
const narrowedScope = /(?:只|仅)(?:对|查|看|比较)|(?:开头|结尾|前缀|后缀|匹配)|(?:这|那)(?:几|两|\d+|些)张表|(?:过去|最近|近|前)\s*(?:\d+|[一二两三四五六七八九十]+)\s*(?:天|工作日|周|月|年)|(?:排除|不含)(?!(?:系统|临时))/u
const exactRows = /(?:精确|准确|实际|真实)(?:的)?\s*(?:行数|记录数|数据条数)|按\s*(?:实际\s*)?(?:行数|记录数|数据条数)|逐表\s*(?:计数|统计|count)|(?:每|逐|所有)[个张一\s]*表.{0,12}(?:COUNT|计数|行数)|\bcount\s*(?:\(\s*\*\s*\)|(?:一下\s*)?(?:每(?:张|个)|所有|every|each|all)\s*)|\b(?:exact|actual)\s+row\s+counts?\b/iu
const tableWords = /表|\btables?\b/iu
const bareContinuation = /^(?:(?:请|麻烦|你)\s*)?(?:继续(?:查(?:询)?)?|接着查|再试(?:试|一次)?|重试)(?:\s*(?:吧|一下))?[\s。.!！?？]*$/u
const chineseDigits = '〇一二三四五六七八九'
const largestTablesQuestion = /^(?:请\s*)?(?:帮我\s*)?(?:(?:查(?:询|看)?(?:一下)?|看看|列出)\s*)?(?:(?:在\s*)?(?:(?:当前|这个|本)?数据库|(?:schema\s+)?(?<schema>[a-z_][\w$]*))\s*(?:下|里|中)\s*的?\s*)?(?:数据量)?最大的\s*(?:\d+|[一二两三四五六七八九十]+)\s*(?:张|个)?\s*(?:数据)?表(?:\s*(?:是哪些|有哪些))?[\s.。!！?？]*$/iu

function topOf(prompt: string): number | undefined {
  const beforeTable = /(?:前|最多的|最大的|最高的)\s*(\d+|[一二两三四五六七八九十]+)\s*(?:张|个)?\s*(?:物理|实体|普通|数据)?表/u.exec(prompt)
  const afterRank = /(?:排名|排行|排序|排|取|列出|给出)\s*前\s*(\d+|[一二两三四五六七八九十]+)(?=\s*(?:名|位|$|[，。,.!?！？]))/u.exec(prompt)
  const english = /\btop\s*(\d+)\b/iu.exec(prompt)
  const text = beforeTable?.[1] ?? afterRank?.[1] ?? english?.[1]
  if (!text) return
  if (/^\d+$/u.test(text)) return Number(text)
  if (text === '两') return 2
  if (text === '十') return 10
  if (text === '二十') return 20
  if (text.startsWith('十') && text.length === 2) return 10 + chineseDigits.indexOf(text[1] ?? '')
  return text.length === 1 ? chineseDigits.indexOf(text) : Number.POSITIVE_INFINITY
}

export function suggestDiskRanking(prompt: string, checkedSchema: string | null): string | undefined {
  const question = largestTablesQuestion.exec(prompt.trim())
  if (!question || (question.groups?.schema && question.groups.schema !== checkedSchema)) return
  const top = topOf(prompt)
  if (top === undefined || top < 1 || top > MAX_RANK_RESULTS) return
  const area = checkedSchema ? ` ${checkedSchema} 下` : '当前数据库中'
  return `按磁盘占用查${area}最大的 ${top} 张表`
}

function schemaOf(prompt: string): string | null {
  const quoted = /\bschema\s*[:：]?\s*"((?:[^"]|"")+)"/iu.exec(prompt)?.[1]
  if (quoted) return quoted.replaceAll('""', '"')
  const before = /\b([A-Za-z_][\w$]*)\s+(?:schema\b|模式)|\b(public)\b\s*(?:里|中|下)/iu.exec(prompt)
  const after = /\bschema\s*[:：]?\s*([A-Za-z_][\w$]*)/iu.exec(prompt)?.[1]
  const namedArea = /(?:在|查|查询)\s*([A-Za-z_][\w$]*)\s*(?:下|里|中)(?:的|面|\s|按)/iu.exec(prompt)?.[1]
  return before?.[1] ?? before?.[2] ?? after ?? namedArea ?? null
}

function readIntent(prompt: string) {
  if (!tableWords.test(prompt) || noRanking.test(prompt) || narrowedScope.test(prompt)) return
  const top = topOf(prompt)
  const schema = schemaOf(prompt)
  // 明确提到 schema 却没给出可辨认的名称时，不能扩大成全库读取。
  if ((/\bschema\b|模式/iu.test(prompt) && !schema) || (schema && Buffer.byteLength(schema) > 63)) return
  return { top, schema, exact: exactRows.test(prompt) }
}

export function resolveRankScope(prompt: string, continuation: boolean, loadHistory: () => RankHistory): RankSelection | undefined {
  const current = readIntent(prompt)
  if (!continuation && !current?.exact) return
  if (!continuation && current?.top !== undefined) return { schema: current.schema, top: current.top }

  let followup = continuation ? undefined : current
  let sameAsset = true
  const selection = (scope: RankScope): RankSelection => sameAsset ? scope : { ...scope, needsScopeConfirmation: true }
  for (const item of loadHistory()) {
    sameAsset &&= item.sameAsset !== false
    const goal = savedRankGoal.safeParse(item.goal)
    if (continuation && goal.success) {
      return selection({ schema: goal.data.schema, top: goal.data.top, tableScope: goal.data.tableScope ?? 'physical' })
    }
    if (bareContinuation.test(item.prompt.trim())) continue
    const previous = readIntent(item.prompt)
    if (!previous) break
    if (previous.top !== undefined) {
      if (previous.exact || followup?.exact) return selection({ schema: followup?.schema ?? previous.schema, top: previous.top })
      break
    }
    if (!followup && previous.exact) followup = previous
    else break
  }
}
