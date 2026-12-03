<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { Asset, ChatEvent, ChatUpdate, Conversation, Projection, StartedRun, SteerAvailability, SteerRunInput, WriteStatus } from '../shared/contracts'
import { environmentLabels, kindLabels, toolLabels, writeLabels } from './labels'
import ReplyMarkdown from './ReplyMarkdown'

type TimelineItem = Exclude<ChatEvent, { kind: 'started' | 'text' | 'steer-applied' | 'steer-availability' }>
  | { kind: 'reply'; text: string; step?: number; beforeSteer?: boolean }
type Run = {
  id: string
  prompt: string
  assets: string[]
  resumedFrom?: string
  timeline: TimelineItem[]
  availability: SteerAvailability
  appliedNotes: Set<string>
  finished: boolean
}
type SteerDraft = StartedRun & { text: string; noteId?: string }
const props = defineProps<{
  visible: boolean
  assets: Asset[]
  updates: ChatUpdate[]
  modelConfigured: boolean
  busy: string
  conversation?: Conversation
  conversationId?: string
  conversations: Conversation[]
  archivedList: boolean
  activeRun: StartedRun | null
  hasMoreConversations: boolean
  hasOlderMessages: boolean
  loadingList: boolean
  loadingConversation: boolean
  loadingOlder: boolean
}>()
const emit = defineEmits<{
  start: [prompt: string, assetIds: string[], accepted: () => void]
  steer: [input: SteerRunInput, accepted: () => void]
  resume: [id: string]
  stop: [id: string]
  decide: [id: string, approve: boolean]
  manage: []
  model: []
  open: [id: string]
  new: []
  showList: [archived: boolean]
  setArchived: [id: string, archived: boolean]
  moreConversations: []
  olderMessages: []
}>()

const prompt = ref('')
const steerDraft = ref<SteerDraft>()
const selectedAssets = ref<string[]>([])
const transcript = ref<HTMLElement>()
const now = ref(Date.now())
const dates = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
let clock: ReturnType<typeof setInterval> | undefined
let scrollAnchor: { height: number; top: number } | undefined
let scrollToLatest = true

onMounted(() => { clock = setInterval(() => { now.value = Date.now() }, 1000) })
onUnmounted(() => clearInterval(clock))

function validAssetIds(ids: string[]) {
  return ids.filter(id => props.assets.some(asset => asset.id === id))
}

function matchesSelection(ids: string[]) {
  return ids.length === selectedAssets.value.length && ids.every(id => selectedAssets.value.includes(id))
}

watch(() => props.assets, () => {
  selectedAssets.value = validAssetIds(selectedAssets.value)
})
watch(() => props.conversationId, () => {
  selectedAssets.value = []
  prompt.value = ''
  scrollAnchor = undefined
  scrollToLatest = true
})
watch(() => props.conversation, conversation => {
  if (conversation) selectedAssets.value = validAssetIds(conversation.assetIds)
})

const runs = computed(() => {
  const byId = new Map<string, Run>()
  for (const { event } of props.updates) {
    if (event.kind === 'started') {
      byId.set(event.runId, {
        id: event.runId, prompt: event.prompt, assets: event.assets, resumedFrom: event.resumedFrom,
        timeline: [], availability: 'open', appliedNotes: new Set(), finished: false,
      })
      continue
    }
    const run = byId.get(event.runId)
    if (!run) continue
    if (event.kind === 'text') {
      const last = run.timeline.at(-1)
      if (last?.kind === 'reply' && last.step === event.step) last.text += event.delta
      else run.timeline.push({ kind: 'reply', text: event.delta, step: event.step })
    } else if (event.kind === 'steer-availability') {
      run.availability = event.availability
    } else if (event.kind === 'steer-applied') {
      for (const noteId of event.noteIds) run.appliedNotes.add(noteId)
      for (const item of run.timeline) {
        if (item.kind === 'reply') item.beforeSteer = true
      }
    } else {
      if (event.kind === 'finished') run.finished = true
      // 已产生证据的操作只留结果行，执行中则继续显示工具进度。
      const previous = run.timeline.at(-1)
      if (event.kind === 'evidence' && previous?.kind === 'tool'
        && previous.tool === event.evidence.tool && previous.assetName === event.evidence.assetName) run.timeline.pop()
      run.timeline.push(event)
    }
  }
  return [...byId.values()]
})

const writeEvents = computed(() => {
  const latest = new Map<string, { status: WriteStatus; message: string }>()
  for (const { event } of props.updates) {
    if (event.kind === 'write') latest.set(event.id, event)
  }
  return latest
})
const runningHere = computed(() => props.activeRun?.conversationId === props.conversationId && Boolean(props.activeRun))
const running = computed(() => runs.value.find(run => run.id === props.activeRun?.runId))
const runningAssets = computed(() => running.value?.assets ?? [])
const steerAvailability = computed(() => running.value?.availability ?? 'open')
const steerHelp = computed(() => {
  if (steerAvailability.value === 'approval') return '正在处理审批或写入核对，草稿会保留。'
  if (steerAvailability.value === 'finishing') return '本轮正在收尾，草稿会保留。'
  return '当前步骤结束后，助手会根据补充提示继续排查。'
})
const visibleSteerDraft = computed(() => {
  const draft = steerDraft.value
  if (draft && draft.conversationId === props.conversationId && (!runningHere.value || draft.runId === props.activeRun?.runId)) {
    return draft
  }
})
const composerDraft = computed({
  get: () => visibleSteerDraft.value?.text ?? (runningHere.value ? '' : prompt.value),
  set(text: string) {
    const active = props.activeRun
    if (active && runningHere.value) {
      const prior = visibleSteerDraft.value
      steerDraft.value = { ...active, text, noteId: prior?.text.trim() === text.trim() ? prior.noteId : undefined }
    } else {
      if (visibleSteerDraft.value) steerDraft.value = undefined
      prompt.value = text
    }
  },
})

const suggestedInput = computed(() => {
  if (!props.visible || !props.conversationId || props.conversation?.id !== props.conversationId
    || props.conversation.archived || props.activeRun || props.busy || props.loadingConversation
    || !props.modelConfigured || composerDraft.value) return

  const latest = runs.value.at(-1)?.timeline.at(-1)
  if (latest?.kind !== 'finished' || latest.status !== 'completed' || !latest.suggestedInput) return
  const suggestion = latest.suggestedInput
  const assets = 'assets' in suggestion ? suggestion.assets : [{ id: suggestion.assetId, revision: suggestion.assetRevision }]
  if (matchesSelection(assets.map(asset => asset.id))
    && assets.every(expected => props.assets.some(asset => asset.id === expected.id && asset.revision === expected.revision))) {
    return suggestion.text
  }
})

watch([() => props.updates, () => props.loadingConversation, () => props.visible], async ([updates, loading, visible], [previousUpdates]) => {
  const panel = transcript.value
  if (!panel || !visible || loading || scrollAnchor || props.loadingOlder) return
  const receiving = updates !== previousUpdates && panel.clientHeight > 0
  const nearBottom = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 120
  if (!scrollToLatest && !(receiving && nearBottom)) return
  const conversationId = props.conversationId
  await nextTick()
  // 首次恢复的会话在工作台显示前就可能加载完毕，此时容器还没有滚动高度。
  if (!props.visible || props.loadingConversation || conversationId !== props.conversationId || scrollAnchor || !panel.clientHeight) return
  panel.scrollTop = panel.scrollHeight
  scrollToLatest = false
})
watch(() => props.loadingOlder, async loading => {
  const anchor = scrollAnchor
  const panel = transcript.value
  if (loading || !anchor || !panel) return
  scrollAnchor = undefined
  await nextTick()
  panel.scrollTop = anchor.top + panel.scrollHeight - anchor.height
})

function loadOlder() {
  const panel = transcript.value
  if (panel) scrollAnchor = { height: panel.scrollHeight, top: panel.scrollTop }
  emit('olderMessages')
}

function startNew() {
  prompt.value = ''
  selectedAssets.value = []
  emit('new')
}

function acceptSuggestedInput(event: KeyboardEvent) {
  const suggestion = suggestedInput.value
  if (!suggestion || event.isComposing) return
  event.preventDefault()
  composerDraft.value = suggestion
}

function submit() {
  const text = composerDraft.value.trim()
  if (props.busy || props.conversation?.archived || props.loadingConversation || !text) return
  const active = props.activeRun
  if (active) {
    if (!runningHere.value || steerAvailability.value !== 'open') return
    const noteId = visibleSteerDraft.value?.noteId ?? crypto.randomUUID()
    steerDraft.value = { ...active, text, noteId }
    emit('steer', { runId: active.runId, noteId, text }, () => {
      if (steerDraft.value?.runId === active.runId && steerDraft.value.noteId === noteId) steerDraft.value = undefined
    })
    return
  }
  if (!props.modelConfigured || !selectedAssets.value.length) return
  const draft = visibleSteerDraft.value
  emit('start', text, [...selectedAssets.value], () => {
    if (draft && draft === steerDraft.value) steerDraft.value = undefined
    if (!draft && prompt.value.trim() === text) prompt.value = ''
  })
}

function display(value: Projection) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

function pending(runId: string, cardId: string, expiresAt: number) {
  return props.activeRun?.runId === runId && !writeEvents.value.has(cardId) && now.value < expiresAt
}
</script>

<template>
  <div class="workspace-grid">
    <section class="chat panel" aria-label="统一聊天">
      <header class="panel-heading chat-heading">
        <div class="chat-heading-title"><h2 :title="conversation?.title">{{ conversation?.title ?? '新会话' }}</h2>
          <p v-if="conversation?.legacy && !conversation.archived">旧版会话 · 原工具结果可回看，续聊时按当前资产重新查询。</p>
        </div>
        <button v-if="conversation" type="button" class="button button-secondary"
          :disabled="Boolean(busy) || runningHere" @click="emit('setArchived', conversation.id, !conversation.archived)">
          {{ conversation.archived ? '恢复会话' : '归档会话' }}
        </button>
      </header>
      <div ref="transcript" class="transcript" aria-label="对话内容">
        <p v-if="loadingConversation" class="help" role="status">正在打开会话…</p>
        <div v-else-if="!runs.length" class="chat-empty">
          <p v-if="modelConfigured && assets.length">选择资产后，在下方输入问题。</p>
          <p v-else-if="modelConfigured">添加连接后即可查询。</p>
          <button v-if="!modelConfigured" class="button button-secondary" type="button" @click="emit('model')">配置模型</button>
        </div>
        <template v-else>
          <button v-if="hasOlderMessages" type="button" class="button button-quiet older-messages" :disabled="loadingOlder" @click="loadOlder">
            {{ loadingOlder ? '正在加载…' : '加载更早消息' }}
          </button>
          <article v-for="run in runs" :key="run.id" class="chat-turn" :data-run-id="run.id">
            <div class="message message-user">
              <span class="message-label">你</span><p>{{ run.resumedFrom ? '继续排查' : run.prompt }}</p>
            </div>
          <template v-for="(item, index) in run.timeline" :key="index">
            <div v-if="item.kind === 'reply'" class="message message-reply">
              <span class="message-label">{{ item.beforeSteer ? '助手 · 补充前' : '助手' }}</span>
              <ReplyMarkdown :text="item.text" />
            </div>
            <div v-else-if="item.kind === 'steer-queued'" class="message message-user">
              <span class="message-label">你 · 补充提示</span><p>{{ item.text }}</p>
              <small class="muted" role="status">{{ run.appliedNotes.has(item.noteId)
                ? '已加入请求' : run.finished ? '本轮结束前未生效' : '已排队' }}</small>
            </div>
            <p v-else-if="item.kind === 'tool'" class="timeline-detail">
              <span class="timeline-dot"></span>{{ toolLabels[item.tool] ?? item.tool }}<span class="muted">{{ item.assetName }}</span>
              <span v-if="!run.finished && index === run.timeline.length - 1" class="timeline-state">执行中</span>
            </p>
            <details v-else-if="item.kind === 'evidence'" class="evidence" :class="{ 'evidence-failed': !item.evidence.ok }">
              <summary>
                <strong>{{ toolLabels[item.evidence.tool] ?? item.evidence.tool }}</strong>
                <span class="evidence-asset" :title="item.evidence.assetName">{{ item.evidence.assetName }}</span>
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
              <div v-if="pending(run.id, item.card.id, item.card.expiresAt)" class="approval-actions">
                <button type="button" class="button button-warning" :disabled="Boolean(busy)" @click="emit('decide', item.card.id, true)">确认失效</button>
                <button type="button" class="button button-quiet" :disabled="Boolean(busy)" @click="emit('decide', item.card.id, false)">拒绝</button>
                <span class="muted">剩余 {{ Math.ceil((item.card.expiresAt - now) / 1000) }} 秒</span>
              </div>
              <p v-else class="approval-status" role="status">{{ writeLabels[writeEvents.get(item.card.id)?.status ?? 'stale'] }}</p>
            </section>
            <p v-else-if="item.kind === 'write' && item.status !== 'approved'" class="timeline-detail">
              <span class="timeline-dot"></span><strong>{{ writeLabels[item.status] }}</strong><span>{{ item.message }}</span>
            </p>
            <div v-else-if="item.kind === 'finished' && item.status === 'paused'" class="run-footnote">
              <p>{{ item.message }}</p>
              <template v-if="run.id === runs.at(-1)?.id && !conversation?.archived">
                <p v-if="!matchesSelection(item.assetIds)">重新选中本段的资产即可继续排查。</p>
                <button type="button" class="button button-secondary"
                  :disabled="Boolean(busy) || Boolean(activeRun) || !matchesSelection(item.assetIds)" @click="emit('resume', run.id)">继续排查</button>
              </template>
            </div>
            <p v-else-if="item.kind === 'finished'" class="run-footnote" :class="{ 'form-error': item.status === 'failed' }">
              {{ item.message || (item.status === 'completed' ? '本轮已结束' : item.status === 'cancelled' ? '已取消运行' : '运行失败') }}
            </p>
          </template>
          </article>
        </template>
      </div>
      <div v-if="conversation?.archived" class="composer">
        <div class="composer-actions">
          <p class="muted">会话已归档，恢复后可继续发送消息。</p>
          <button v-if="activeRun" class="button button-quiet" type="button" @click="emit('open', activeRun.conversationId)">查看正在运行的会话</button>
        </div>
      </div>
      <form v-else class="composer" @submit.prevent="submit">
        <label class="sr-only" for="run-prompt">{{ runningHere ? '补充提示' : '排障问题' }}</label>
        <textarea id="run-prompt" v-model="composerDraft" rows="2" :maxlength="runningHere ? 4096 : 5000"
          :placeholder="runningHere ? '补充当前查询条件' : suggestedInput ?? '输入排障问题'"
          :aria-describedby="runningHere ? 'steer-state' : suggestedInput ? 'suggested-input-help' : undefined"
          @keydown.tab.exact="acceptSuggestedInput"
          @keydown.ctrl.enter.prevent="submit" @keydown.meta.enter.prevent="submit" />
        <div class="composer-actions">
          <button v-if="activeRun && !runningHere" class="button button-quiet" type="button" @click="emit('open', activeRun.conversationId)">查看正在运行的会话</button>
          <span v-else-if="runningHere" id="steer-state" class="muted" role="status">{{ steerHelp }}</span>
          <span v-else class="muted">
            {{ `已选 ${selectedAssets.length} 个资产` }}
            <template v-if="suggestedInput">
              <span aria-hidden="true"> · </span>
              <span id="suggested-input-help"><span class="sr-only">{{ suggestedInput }}。</span><span>按 Tab 采纳</span></span>
            </template>
          </span>
          <button v-if="activeRun" class="button button-secondary" type="button" :disabled="Boolean(busy)" @click="emit('stop', activeRun.runId)">取消运行</button>
          <button v-if="runningHere" class="button button-primary" type="submit"
            :disabled="Boolean(busy) || loadingConversation || steerAvailability !== 'open' || !composerDraft.trim()">补充提示</button>
          <button v-else-if="!activeRun" class="button button-primary" type="submit"
            :disabled="Boolean(busy) || loadingConversation || !selectedAssets.length || !composerDraft.trim() || !modelConfigured"
            title="Ctrl + Enter">发送</button>
        </div>
      </form>
    </section>
    <aside class="workspace-aside">
      <section class="panel conversation-panel" aria-label="会话列表">
        <header class="panel-heading">
          <h2>会话</h2><button type="button" class="button button-secondary" @click="startNew">新建会话</button>
        </header>
        <div class="conversation-filters" role="group" aria-label="会话筛选">
          <button type="button" class="button button-quiet" :aria-pressed="!archivedList" @click="emit('showList', false)">未归档</button>
          <button type="button" class="button button-quiet" :aria-pressed="archivedList" @click="emit('showList', true)">已归档</button>
        </div>
        <div v-if="conversations.length" class="conversation-list">
          <button v-for="item in conversations" :key="item.id" type="button" class="conversation-item"
            :aria-current="item.id === conversationId ? 'true' : undefined" :data-conversation-id="item.id" @click="emit('open', item.id)">
            <strong>{{ item.title }}</strong>
            <span>{{ activeRun?.conversationId === item.id ? '运行中' : item.legacy && !item.updatedAt ? '旧版记录' : dates.format(item.updatedAt) }}</span>
          </button>
        </div>
        <p v-else class="scope-empty">{{ loadingList ? '正在加载会话…' : archivedList ? '暂无归档会话' : '暂无会话' }}</p>
        <button v-if="hasMoreConversations" type="button" class="button button-quiet more-conversations" :disabled="loadingList" @click="emit('moreConversations')">
          {{ loadingList ? '正在加载…' : '更多会话' }}
        </button>
      </section>
      <section v-if="!conversation?.archived" class="panel asset-scope">
        <header class="panel-heading"><div><h2>本轮资产</h2><p v-if="selectedAssets.length === 12">最多选择 12 个资产</p></div></header>
        <div v-if="assets.length" class="scope-list">
          <label v-for="asset in assets" :key="asset.id" class="scope-item">
            <input v-model="selectedAssets" type="checkbox" :value="asset.id" :disabled="runningHere || loadingConversation || (selectedAssets.length >= 12 && !selectedAssets.includes(asset.id))" :aria-label="`选择资产 ${asset.config.name}`">
            <span class="scope-text"><strong>{{ asset.config.name }}</strong><small>{{ kindLabels[asset.config.kind] }} · {{ environmentLabels[asset.config.environment] }}</small></span>
          </label>
        </div>
        <div v-else class="scope-empty"><p>还没有可用资产。</p><button class="button button-secondary" @click="emit('manage')">添加连接</button></div>
      </section>
      <section v-if="runningAssets.length" class="run-context">
        <h3>正在使用</h3><p>{{ runningAssets.join('、') }}</p>
      </section>
    </aside>
  </div>
</template>
