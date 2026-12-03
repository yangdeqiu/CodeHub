import { z } from 'zod'
import { containsSensitiveText } from './memory-store'

const marker = '[[CODEHUB_USER_INPUT]]'
const markerStem = '[[CODEHUB_'
const maxFrame = 1024
const credentials = /密码|口令|密钥|令牌|凭据|验证码|\b(?:password|passphrase|credential|api[ _-]?key|access[ _-]?token)\b/iu
const oneLine = /^[^\p{Cc}\u2028\u2029]+$/u
const frame = z.object({
  request: z.string().trim().min(4).max(200).regex(oneLine),
  draft: z.string().trim().min(4).max(160).regex(oneLine),
}).strict()

export const inputSuggestionInstruction = [
  '只有当最终正文明确请用户补充一项继续当前任务所必需的信息时，才附上输入建议。先写完整正文，再独占最后一行输出标记和 JSON。',
  'request 必须逐字引用正文实际提出的单行请求。draft 是可直接填进输入框的简短用户消息，给缺失材料留出位置。',
  '问题已答完、仅提供可选后续、仍需调用工具、等待审批或写入授权、需要凭据，或没有明确可填写的内容时，省略建议。',
  `例如 SQL 性能分析必须等待原文，正文写「请贴出完整的 SQL 原文。」后可另起一行输出：${marker}{"request":"请贴出完整的 SQL 原文。","draft":"请评估下面这条 SQL 的性能："}`,
].join('\n')

export class InputSuggestionText {
  private line: 'prefix' | 'body' | 'frame' = 'prefix'
  private prefix = ''
  private frameText = ''
  private seenFrame = false
  private invalidFrame = false

  push(delta: string): string {
    const parts = delta.split('\n')
    let visible = ''
    for (const [index, part] of parts.entries()) {
      visible += this.pushLine(part)
      if (index === parts.length - 1) break
      if (this.line !== 'frame') visible += this.flush() + '\n'
      this.line = 'prefix'
    }
    return visible
  }

  private pushLine(part: string): string {
    if (this.line === 'prefix') {
      const start = this.prefix + part
      this.prefix = ''
      if (start.startsWith(marker)) {
        this.invalidFrame ||= this.seenFrame
        this.seenFrame = true
        this.line = 'frame'
        part = start.slice(marker.length)
      } else if (marker.startsWith(start)) {
        // SSE 可以拆开标记。只保留仍可能是标记的行首。
        this.prefix = start
        return ''
      } else {
        this.line = 'body'
        part = start
      }
    }
    if (this.line === 'frame') {
      this.invalidFrame ||= this.frameText.length + part.length > maxFrame
      this.frameText = this.invalidFrame ? '' : this.frameText + part
      return ''
    }
    if (this.seenFrame && part.trim()) this.invalidFrame = true
    return part
  }

  flush(): string {
    const text = this.prefix
    this.prefix = ''
    // 流中断时保留普通方括号，已经能识别出的半截标记也按元数据处理。
    if (text.startsWith('[[CODE')) {
      this.invalidFrame = true
      return ''
    }
    if (this.seenFrame && text.trim()) this.invalidFrame = true
    return text
  }

  draftFor(reply: string): string | undefined {
    if (!this.seenFrame || this.invalidFrame) return
    let value: unknown
    try {
      value = JSON.parse(this.frameText)
    } catch {
      return
    }
    const candidate = frame.safeParse(value)
    if (!candidate.success) return
    const { request, draft } = candidate.data
    if (!reply.includes(request) || credentials.test(request) || credentials.test(draft)
      || draft.includes(markerStem) || containsSensitiveText(draft)) return
    return draft
  }
}

export function stripInputSuggestion(text: string): string {
  const output = new InputSuggestionText()
  return output.push(text) + output.flush()
}
