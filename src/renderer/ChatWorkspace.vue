<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { Asset, ChatEvent, Projection, WriteStatus } from '../shared/contracts'
import { environmentLabels, kindLabels, toolLabels, writeLabels } from './labels'

type Run = { id: string; prompt: string; assets: string[]; events: ChatEvent[]; finished?: Extract<ChatEvent, { kind: 'finished' }> }
type TimelineItem = Exclude<ChatEvent, { kind: 'started' | 'text' }> | { kind: 'reply'; text: string }
const props = defineProps<{ assets: Asset[]; events: ChatEvent[]; modelConfigured: boolean; busy: string }>()
const emit = defineEmits<{
  start: [prompt: string, assetIds: string[], started: (runId: string) => void]
  stop: [id: string]
  decide: [id: string, approve: boolean]
  manage: []
  model: []
}>()

const prompt = ref('')
const selectedAssets = ref<string[]>([])
const viewedRunId = ref('')
const transcript = ref<HTMLElement>()
const now = ref(Date.now())
let clock: ReturnType<typeof setInterval> | undefined

onMounted(() => { clock = setInterval(() => { now.value = Date.now() }, 1000) })
onUnmounted(() => clearInterval(clock))

watch(() => props.assets, (assets) => {
  selectedAssets.value = selectedAssets.value.filter((id) => assets.some((asset) => asset.id === id))
})

const runs = computed(() => {
  const byId = new Map<string, Run>()
  for (const event of props.events) {
    if (event.kind === 'started') {
      byId.set(event.runId, { id: event.runId, prompt: event.prompt, assets: event.assets, events: [] })
      continue
    }
    const run = byId.get(event.runId)
    if (!run) continue
    if (event.kind === 'finished') run.finished = event
    run.events.push(event)
  }
  return [...byId.values()].reverse()
})

const activeRun = computed(() => runs.value.find((run) => !run.finished))
const viewedRun = computed(() => runs.value.find((run) => run.id === viewedRunId.value) ?? activeRun.value ?? runs.value[0])
const writeEvents = computed(() => {
  const latest = new Map<string, { status: WriteStatus; message: string }>()
  for (const event of viewedRun.value?.events ?? []) {
    if (event.kind === 'write') latest.set(event.id, event)
  }
  return latest
})
const timeline = computed(() => {
  const items: TimelineItem[] = []
  for (const event of viewedRun.value?.events ?? []) {
    if (event.kind === 'started') continue
    if (event.kind === 'text') {
      const last = items.at(-1)
      if (last?.kind === 'reply') last.text += event.delta
      else items.push({ kind: 'reply', text: event.delta })
    } else {
      items.push(event)
    }
  }
  return items
})

watch(() => [props.events.length, viewedRun.value?.id], async () => {
  const panel = transcript.value
  if (!panel) return
  const nearBottom = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 120
  await nextTick()
  if (nearBottom) panel.scrollTop = panel.scrollHeight
})

function submit() {
  if (activeRun.value || !props.modelConfigured || !prompt.value.trim() || !selectedAssets.value.length) return
  emit('start', prompt.value.trim(), [...selectedAssets.value], (runId) => {
    viewedRunId.value = runId
    prompt.value = ''
  })
}

function selectRun(event: Event) {
  if (event.target instanceof HTMLSelectElement) viewedRunId.value = event.target.value
}

function display(value: Projection) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

function pending(cardId: string, expiresAt: number) {
  return activeRun.value?.id === viewedRun.value?.id && !writeEvents.value.has(cardId) && now.value < expiresAt
}
</script>

<template>
  <div class="workspace-grid">
    <section class="chat panel" aria-label="统一聊天">
      <header class="panel-heading chat-heading">
        <div><h2>排障对话</h2><p>在已选资产上查找并核对证据。</p></div>
        <label v-if="runs.length" class="history-picker"><span class="sr-only">对话历史</span>
          <select aria-label="对话历史" :value="viewedRun?.id" @change="selectRun">
            <option v-for="run in runs" :key="run.id" :value="run.id">{{ run.prompt.slice(0, 36) }}</option>
          </select>
        </label>
      </header>
      <div ref="transcript" class="transcript" aria-label="对话内容">
        <div v-if="!viewedRun" class="chat-empty">
          <span class="chat-mark" aria-hidden="true">›_</span>
          <h3>从一个排障问题开始</h3>
          <p>选择配置库、缓存或服务主机，然后描述你看到的现象。</p>
          <button v-if="!modelConfigured" class="button button-secondary" type="button" @click="emit('model')">配置模型</button>
        </div>
        <template v-else>
          <div class="message message-user">
            <span class="message-label">你</span><p>{{ viewedRun.prompt }}</p>
          </div>
          <template v-for="(item, index) in timeline" :key="`${viewedRun.id}:${index}`">
            <div v-if="item.kind === 'reply'" class="message message-reply">
              <span class="message-label">助手</span><p>{{ item.text }}</p>
            </div>
            <p v-else-if="item.kind === 'tool'" class="timeline-detail">
              <span class="timeline-dot"></span>{{ toolLabels[item.tool] ?? item.tool }}<span class="muted">{{ item.assetName }}</span>
            </p>
            <details v-else-if="item.kind === 'evidence'" class="evidence" open>
              <summary><span class="status-dot" :class="{ danger: !item.evidence.ok }"></span>
                <strong>{{ item.evidence.assetName }}</strong>
                <span class="muted">{{ toolLabels[item.evidence.tool] ?? item.evidence.tool }}</span>
                <span class="evidence-status">{{ item.evidence.ok ? '成功' : '失败' }} · {{ item.evidence.durationMs }} ms</span>
              </summary>
              <div class="evidence-meta">
                <span v-if="item.evidence.environment">{{ environmentLabels[item.evidence.environment] }}环境</span><code>{{ item.evidence.id }}</code>
              </div>
              <pre>{{ display(item.evidence.data) }}</pre>
            </details>
            <section v-else-if="item.kind === 'approval'" class="approval" aria-label="缓存失效确认">
              <p class="approval-title">确认缓存失效</p>
              <div class="approval-facts">
                <span>资产</span><strong>{{ item.card.assetName }} · {{ environmentLabels[item.card.environment] }}环境</strong>
                <template v-if="item.card.endpoint"><span>连接地址</span><code>{{ item.card.endpoint }}</code></template>
                <template v-if="item.card.database !== undefined"><span>数据库</span><code>{{ item.card.database }}</code></template>
                <span>目标键</span><code>{{ item.card.key }}</code>
                <span>原 TTL</span><strong>{{ Math.ceil(item.card.ttlMs / 1000) }} 秒</strong>
              </div>
              <p class="help">移除这一个缓存键。是否回填取决于服务后续访问。</p>
              <div v-if="pending(item.card.id, item.card.expiresAt)" class="approval-actions">
                <button type="button" class="button button-warning" :disabled="Boolean(busy)" @click="emit('decide', item.card.id, true)">确认失效</button>
                <button type="button" class="button button-quiet" :disabled="Boolean(busy)" @click="emit('decide', item.card.id, false)">拒绝</button>
                <span class="muted">剩余 {{ Math.ceil((item.card.expiresAt - now) / 1000) }} 秒</span>
              </div>
              <p v-else class="approval-status" role="status">{{ writeLabels[writeEvents.get(item.card.id)?.status ?? 'stale'] }}</p>
            </section>
            <p v-else-if="item.kind === 'write' && item.status !== 'approved'" class="timeline-detail">
              <span class="timeline-dot"></span><strong>{{ writeLabels[item.status] }}</strong><span>{{ item.message }}</span>
            </p>
            <p v-else-if="item.kind === 'finished'" class="run-footnote" :class="{ 'form-error': item.status === 'failed' }">
              {{ item.message || (item.status === 'completed' ? '本轮已结束' : item.status === 'cancelled' ? '已取消运行' : '运行失败') }}
            </p>
          </template>
        </template>
      </div>
      <form class="composer" @submit.prevent="submit">
        <label class="sr-only" for="run-prompt">排障问题</label>
        <textarea id="run-prompt" v-model="prompt" rows="3" maxlength="5000" placeholder="例如：为什么测试服务还在使用旧的配置版本？" @keydown.ctrl.enter.prevent="submit" @keydown.meta.enter.prevent="submit" />
        <div class="composer-actions">
          <span class="muted">{{ activeRun ? '运行中' : `已选 ${selectedAssets.length} 个资产` }}</span>
          <button v-if="activeRun" class="button button-secondary" type="button" :disabled="Boolean(busy)" @click="emit('stop', activeRun.id)">取消运行</button>
          <button v-else class="button button-primary" type="submit" :disabled="Boolean(busy) || !selectedAssets.length || !prompt.trim() || !modelConfigured">发送 <span aria-hidden="true">↑</span></button>
        </div>
      </form>
    </section>
    <aside class="workspace-aside">
      <section class="panel asset-scope">
        <header class="panel-heading"><div><h2>本轮资产</h2><p>每次运行最多选择 12 个。</p></div></header>
        <div v-if="assets.length" class="scope-list">
          <label v-for="asset in assets" :key="asset.id" class="scope-item">
            <input v-model="selectedAssets" type="checkbox" :value="asset.id" :disabled="Boolean(activeRun) || (selectedAssets.length >= 12 && !selectedAssets.includes(asset.id))" :aria-label="`选择资产 ${asset.config.name}`">
            <span class="scope-text"><strong>{{ asset.config.name }}</strong><small>{{ kindLabels[asset.config.kind] }} · {{ environmentLabels[asset.config.environment] }}</small></span>
          </label>
        </div>
        <div v-else class="scope-empty"><p>还没有可用资产。</p><button class="button button-secondary" @click="emit('manage')">添加连接</button></div>
      </section>
      <section v-if="activeRun?.assets.length" class="run-context">
        <h3>正在使用</h3><p>{{ activeRun.assets.join('、') }}</p>
      </section>
    </aside>
  </div>
</template>
