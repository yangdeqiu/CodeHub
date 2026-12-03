import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { APICallError, streamText } from 'ai'
import type { ModelInput } from '../shared/contracts'
import { OperationError } from './errors'

export const MAX_MODEL_OUTPUT_TOKENS = 1400
export const MODEL_STEP_TIMEOUT_MS = 35_000

export function createChatModel({ baseURL, model, apiKey }: Required<ModelInput>, send: typeof fetch = fetch) {
  return createOpenAICompatible({
    name: 'codehub', baseURL, apiKey,
    fetch: (input, init) => send(input, { ...init, redirect: 'error' }),
  })(model)
}

export async function checkModelConnection(settings: Required<ModelInput>): Promise<void> {
  const signal = AbortSignal.timeout(MODEL_STEP_TIMEOUT_MS)
  let hasText = false
  try {
    const response = streamText({
      model: createChatModel(settings), prompt: '请只回复 OK。', maxOutputTokens: MAX_MODEL_OUTPUT_TOKENS,
      maxRetries: 0, abortSignal: signal,
      onError: () => { /* 只向界面返回固定错误信息，避免泄露服务端响应。 */ },
    })
    for await (const part of response.fullStream) {
      if (part.type === 'error') throw part.error
      if (part.type === 'finish' && part.finishReason === 'error') {
        throw new Error('模型流式回复异常结束')
      }
      if (part.type === 'text-delta' && part.text.trim()) hasText = true
    }
    signal.throwIfAborted()
  } catch (error) {
    if (signal.aborted) throw new OperationError('模型连接超时，请检查网络和 API 地址')
    const status = APICallError.isInstance(error) ? error.statusCode : undefined
    switch (status) {
      case 401:
      case 403: throw new OperationError('模型认证失败，请检查 API Key 和模型权限')
      case 404: throw new OperationError('未找到模型接口或模型，请检查 API 地址和模型名称')
      case 429: throw new OperationError('模型服务限流或额度不足，请检查用量')
      default: throw new OperationError('模型连接失败，请检查网络、API 地址和服务状态')
    }
  }
  if (!hasText) throw new OperationError('模型没有返回文本，请检查所填模型和接口兼容性')
}
