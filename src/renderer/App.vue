<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { ActionResult, Asset, AssetInput, AuditItem, McpState, ModelSettings, NewGrant, SteerRunInput } from '../shared/contracts'
import AssetForm from './AssetForm.vue'
import ChatWorkspace from './ChatWorkspace.vue'
import LlmLogViewer from './LlmLogViewer.vue'
import MemoryPage from './MemoryPage.vue'
import { useConversations } from './use-conversations'
import { environmentLabels, kindLabels, toolLabels } from './labels'

const pages = [
  { id: 'chat', label: '工作台', icon: '›_' },
  { id: 'memory', label: '全局记忆', icon: '≋' },
  { id: 'assets', label: '资产管理', icon: '▤' },
  { id: 'model', label: '模型设置', icon: '◈' },
  { id: 'mcp', label: 'MCP', icon: '⇄' },
  { id: 'audit', label: '操作审计', icon: '◷' },
] as const
type Page = (typeof pages)[number]['id']

const desktop = window.codehub
const page = ref<Page>('chat')
const version = ref('')
const assets = ref<Asset[]>([])
const model = ref<ModelSettings | null>(null)
const llmLogging = ref(false)
const showLlmLogs = ref(false)
const mcp = ref<McpState>({ enabled: false, url: '', grants: [] })
const audit = ref<AuditItem[]>([])
const busy = ref('')
const loading = ref(true)
const notice = ref<{ kind: 'ok' | 'error'; text: string }>()
const workbenchVisible = computed(() => page.value === 'chat' && !loading.value)
const managementVisible = computed(() => page.value === 'assets' || page.value === 'model' || page.value === 'memory' || page.value === 'audit')
const editor = ref<{ asset?: Asset }>()
const pendingDelete = ref<Asset>()
const deleteDialog = ref<HTMLDialogElement>()
const baseURL = ref('')
const modelName = ref('')
const modelKey = ref('')
const grantName = ref('')
const grantedAssets = ref<string[]>([])
const newGrant = ref<NewGrant>()
const title = computed(() => pages.find((entry) => entry.id === page.value)?.label)
const assetName = (id: string) => assets.value.find((asset) => asset.id === id)?.config.name ?? '已移除资产'
let unsubscribe: (() => void) | undefined
const chat = useConversations(desktop, message => inform(message, 'error'))
const {
  activeRun, conversation, conversationId, conversations, updates,
  archivedList, listBefore, historyBefore, loadingList, loadingConversation, loadingOlder,
} = chat

watch(deleteDialog, (dialog) => dialog?.showModal(), { flush: 'post' })

function inform(text: string, kind: 'ok' | 'error' = 'ok') {
  notice.value = { kind, text }
}

async function perform<T>(label: string, operation: () => Promise<ActionResult<T>>): Promise<T | undefined> {
  if (busy.value) return
  if (!desktop) {
    inform('打开 CodeHub 桌面应用以使用本地功能。', 'error')
    return
  }
  busy.value = label
  notice.value = undefined
  try {
    const result = await operation()
    if (result.ok) return result.value
    inform(result.message, 'error')
  } catch {
    inform('本地操作失败，请重试。', 'error')
  } finally {
    busy.value = ''
  }
}

function resetModel() {
  baseURL.value = model.value?.baseURL ?? ''
  modelName.value = model.value?.model ?? ''
  modelKey.value = ''
}

onMounted(async () => {
  if (!desktop) {
    loading.value = false
    inform('打开 CodeHub 桌面应用以使用本地功能。', 'error')
    return
  }
  unsubscribe = desktop.onChat(chat.consume)
  const snapshot = await perform('snapshot', () => desktop.snapshot())
  if (snapshot) {
    version.value = snapshot.version
    assets.value = snapshot.assets
    model.value = snapshot.model
    llmLogging.value = snapshot.llmLogging
    mcp.value = snapshot.mcp
    audit.value = snapshot.audit
    resetModel()
    await chat.initialize(snapshot.activeRun)
  }
  loading.value = false
})
onUnmounted(() => unsubscribe?.())

function navigate(next: Page) {
  if (next === page.value) return
  page.value = next
  if (!loading.value) notice.value = undefined
  editor.value = undefined
  pendingDelete.value = undefined
  newGrant.value = undefined
  resetModel()
  if (next === 'audit') void refreshAudit()
}

function createAsset() {
  navigate('assets')
  editor.value = {}
}

async function saveAsset(input: AssetInput) {
  const item = await perform('asset', () => desktop.saveAsset(input))
  if (!item) return
  assets.value = [...assets.value.filter((asset) => asset.id !== item.id), item]
    .sort((left, right) => left.config.name.localeCompare(right.config.name, 'zh-CN'))
  const changed = Boolean(input.id)
  editor.value = undefined
  if (changed) await refreshMcp()
  inform('资产已保存。')
}

async function deleteAsset() {
  const target = pendingDelete.value
  if (!target) return
  const result = await perform('delete', () => desktop.deleteAsset(target.id))
  if (result === undefined) return
  assets.value = assets.value.filter((asset) => asset.id !== target.id)
  grantedAssets.value = grantedAssets.value.filter((id) => id !== target.id)
  pendingDelete.value = undefined
  await refreshMcp()
  inform('资产已删除。')
}

function dismissDelete() {
  if (!busy.value) pendingDelete.value = undefined
}

async function refreshMcp() {
  const snapshot = await perform('refresh', () => desktop.snapshot())
  if (snapshot) mcp.value = snapshot.mcp
}

async function testAsset(id: string) {
  const result = await perform(`test:${id}`, () => desktop.testAsset(id))
  if (result) inform(result.message)
}

function modelDraft() {
  return {
    baseURL: baseURL.value.trim(), model: modelName.value.trim(), apiKey: modelKey.value || undefined,
  }
}

async function testModel(event: MouseEvent) {
  const button = event.currentTarget
  if (!(button instanceof HTMLButtonElement) || !button.form?.reportValidity()) return
  const result = await perform('test-model', () => desktop.testModel(modelDraft()))
  if (result) inform(result.message)
}

async function saveModel() {
  const item = await perform('model', () => desktop.saveModel(modelDraft()))
  if (!item) return
  model.value = item
  resetModel()
  inform('模型设置已保存。')
}

async function startRun(prompt: string, assetIds: string[], accepted: () => void) {
  const atView = chat.viewVersion()
  const run = await perform('run', () => desktop.start({ conversationId: conversationId.value, prompt, assetIds }))
  if (!run) return
  if (atView === chat.viewVersion()) accepted()
  await chat.started(run, atView)
}

async function steerRun(input: SteerRunInput, accepted: () => void) {
  const current = activeRun.value
  if (current?.runId !== input.runId || current.conversationId !== conversationId.value) {
    inform('当前会话已无法提交补充提示，草稿已保留。', 'error')
    return
  }
  const result = await perform('steer', () => desktop.steerRun(input))
  if (result === null) accepted()
}

async function openMemorySource(id: string) {
  navigate('chat')
  await chat.openConversation(id)
}

async function resumeRun(id: string) {
  const atView = chat.viewVersion()
  const run = await perform('resume', () => desktop.resume(id))
  if (run) await chat.started(run, atView)
}

async function setConversationArchived(id: string, archived: boolean) {
  const item = await perform('archive', () => desktop.setConversationArchived({ conversationId: id, archived }))
  if (item) await chat.updateArchive(item)
}

async function toggleLlmLogging() {
  const enabled = await perform('llm-logging', () => desktop.setLlmLogging(!llmLogging.value))
  if (enabled !== undefined) llmLogging.value = enabled
}

async function openLlmLogFolder() {
  await perform('llm-log-folder', () => desktop.openLlmLogFolder())
}

async function stopRun(id: string) { await perform('stop', () => desktop.stop(id)) }

async function decide(id: string, approve: boolean) { await perform('decide', () => desktop.decide({ id, approve })) }

async function toggleMcp() {
  const value = await perform('mcp', () => desktop.setMcp(!mcp.value.enabled))
  if (!value) return
  newGrant.value = undefined
  mcp.value = value
  inform(value.enabled ? '已启用本机 MCP。' : '已关闭本机 MCP。')
}

async function addGrant() {
  const value = await perform('grant', () => desktop.addGrant({ name: grantName.value.trim(), assetIds: [...grantedAssets.value] }))
  if (!value) return
  newGrant.value = value
  mcp.value = { ...mcp.value, grants: [...mcp.value.grants, value.grant] }
  grantName.value = ''
  grantedAssets.value = []
}

async function revokeGrant(id: string) {
  const value = await perform(`revoke:${id}`, () => desktop.revokeGrant(id))
  if (!value) return
  if (newGrant.value?.grant.id === id) newGrant.value = undefined
  mcp.value = value
  inform('客户端授权已撤销。')
}

async function copyText(value: string, label: string) {
  try {
    await navigator.clipboard.writeText(value)
    inform(`已复制${label}。`)
  } catch {
    inform(`无法访问剪贴板，请手动复制${label}。`, 'error')
  }
}

async function refreshAudit() {
  const snapshot = await perform('audit', () => desktop.snapshot())
  if (snapshot) audit.value = snapshot.audit
}

const timestamp = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })
const auditLabels: Record<string, string> = {
  started: '已开始', completed: '已完成', succeeded: '成功', success: '成功', ok: '成功',
  failed: '失败', rejected: '拒绝', stale: '已失效', expired: '已到期', approval: '等待确认',
  pending: '等待确认', approved: '已确认', unknown: '结果未知', cancelled: '已取消', denied: '拒绝',
}
const auditTones: Record<string, 'positive' | 'warning' | 'danger'> = {
  completed: 'positive', succeeded: 'positive', success: 'positive', ok: 'positive', approved: 'positive',
  pending: 'warning', approval: 'warning', unknown: 'warning', stale: 'warning', expired: 'warning',
  failed: 'danger', rejected: 'danger', denied: 'danger', 成功: 'positive', 失败: 'danger',
}
</script>

<template>
  <div class="app-shell">
    <aside class="navigation">
      <div class="brand">
        <strong>CodeHub</strong>
        <small v-if="version">版本 {{ version }}</small>
      </div>
      <nav aria-label="主导航">
        <button v-for="item in pages" :key="item.id" type="button" :class="{ active: page === item.id }" :aria-current="page === item.id ? 'page' : undefined" @click="navigate(item.id)">
          <span aria-hidden="true">{{ item.icon }}</span>{{ item.label }}
        </button>
      </nav>
    </aside>

    <main class="main-surface" :class="{ 'main-chat': page === 'chat', 'main-management': managementVisible }">
      <header class="topbar">
        <h1>{{ title }}</h1>
        <div class="top-tools">
          <span v-if="page === 'chat'" class="model-indicator"><span class="status-dot" :class="{ idle: !model }"></span>{{ model?.model || '模型待配置' }}</span>
          <button v-if="page === 'assets' && !editor" type="button" class="button button-primary" :disabled="loading" @click="createAsset">添加资产</button>
          <button v-if="page === 'audit'" type="button" class="button button-secondary" :disabled="Boolean(busy)" @click="refreshAudit">刷新</button>
        </div>
      </header>

      <div v-if="notice" class="notice" :class="`notice-${notice.kind}`" :role="notice.kind === 'error' ? 'alert' : 'status'">
        <span>{{ notice.text }}</span><button class="close-notice" type="button" aria-label="关闭提示" @click="notice = undefined">×</button>
      </div>
      <p v-if="loading" class="panel loading" role="status">正在加载本机工作区…</p>

      <ChatWorkspace v-show="workbenchVisible" :visible="workbenchVisible" :assets="assets" :updates="updates" :model-configured="Boolean(model)" :busy="busy"
        :conversation="conversation" :conversation-id="conversationId" :conversations="conversations" :active-run="activeRun" :archived-list="archivedList"
        :has-more-conversations="Boolean(listBefore)" :has-older-messages="Boolean(historyBefore)"
        :loading-list="loadingList" :loading-conversation="loadingConversation" :loading-older="loadingOlder"
        @start="startRun" @steer="steerRun" @resume="resumeRun" @stop="stopRun" @decide="decide" @manage="createAsset" @model="navigate('model')"
        @open="chat.openConversation" @new="chat.newConversation" @show-list="chat.showList" @set-archived="setConversationArchived"
        @more-conversations="chat.list(true)" @older-messages="chat.olderMessages" />

      <MemoryPage v-if="page === 'memory' && !loading" :model="model" @open-source="openMemorySource" />

      <section v-if="page === 'assets' && !loading" class="management-page" aria-label="资产列表">
        <AssetForm v-if="editor" :key="editor.asset?.id ?? 'new'" :asset="editor.asset" :busy="Boolean(busy)" @save="saveAsset" @close="editor = undefined" />
        <section v-else class="management-section" aria-labelledby="asset-list-heading">
          <header class="management-section-heading">
            <h2 id="asset-list-heading">已保存的资产</h2><small class="management-count">{{ assets.length }} 项</small>
          </header>
          <div v-if="assets.length" class="asset-list">
            <div class="asset-row asset-list-heading" aria-hidden="true">
              <span>资产名称</span><span>类型</span><span>连接地址</span><span>环境</span><span>操作</span>
            </div>
            <article v-for="asset in assets" :key="asset.id" class="asset-row" :aria-label="asset.config.name">
              <div class="asset-row-name">
                <h3>{{ asset.config.name }}</h3>
                <code v-if="asset.config.kind === 'postgres' || asset.config.kind === 'mysql'">{{ asset.config.database }}</code>
              </div>
              <span class="asset-kind">{{ kindLabels[asset.config.kind] }}</span>
              <code class="asset-address">{{ asset.config.host }}:{{ asset.config.port }}</code>
              <span class="asset-environment"><span class="management-status" :data-tone="asset.config.environment === 'production' ? 'warning' : 'neutral'">{{ environmentLabels[asset.config.environment] }}</span></span>
              <div class="row-actions">
                <button class="button button-secondary" type="button" :disabled="Boolean(busy)" @click="testAsset(asset.id)">{{ busy === `test:${asset.id}` ? '测试中…' : '测试连接' }}</button>
                <button class="button button-quiet" type="button" :disabled="Boolean(busy)" @click="editor = { asset }">编辑</button>
                <button class="button button-quiet text-danger" type="button" :disabled="Boolean(busy)" @click="pendingDelete = asset">删除</button>
              </div>
            </article>
          </div>
          <p v-else class="management-empty">暂无资产。用「添加资产」建立第一个连接。</p>
        </section>
      </section>

      <section v-if="page === 'model' && !loading" class="management-page model-page" aria-label="模型设置">
        <section class="management-section" aria-labelledby="model-connection-heading">
          <header class="management-section-heading">
            <h2 id="model-connection-heading">OpenAI 兼容接口</h2>
            <span class="management-status" :data-tone="model ? 'positive' : 'neutral'">{{ model ? '已配置' : '待配置' }}</span>
          </header>
          <form class="app-form management-form" @submit.prevent="saveModel">
            <p class="help">使用支持工具调用的模型。对话和受限工具结果会发送到此地址。更换地址时需提供对应的 API Key。</p>
            <fieldset :disabled="Boolean(busy)" class="bare-fieldset">
              <div class="form-grid">
                <label class="span-2">API 地址<input v-model="baseURL" type="url" required spellcheck="false" placeholder="https://api.openai.com/v1"></label>
                <label>模型名称<input v-model="modelName" required maxlength="160" spellcheck="false" placeholder="模型 ID"></label>
                <label>API Key<input v-model="modelKey" type="password" autocomplete="new-password" :placeholder="model?.hasApiKey ? '已保存，相同地址可留空' : '输入此地址的 API Key'"></label>
              </div>
              <div class="form-actions">
                <button class="button button-secondary" type="button" @click="testModel">{{ busy === 'test-model' ? '测试中…' : '测试连接' }}</button>
                <button class="button button-primary" type="submit">保存模型</button>
              </div>
            </fieldset>
          </form>
        </section>
        <section class="management-section model-logging" aria-labelledby="llm-log-heading">
          <header class="management-section-heading section-heading-action">
            <div class="management-heading-title">
              <h2 id="llm-log-heading">LLM 对话日志</h2>
              <span class="management-status" :data-tone="llmLogging ? 'warning' : 'neutral'">{{ llmLogging ? '正文日志已开启' : '正文日志已关闭' }}</span>
            </div>
            <div class="row-actions">
              <button class="button button-secondary" type="button" :disabled="Boolean(busy)"
                aria-describedby="llm-log-help" @click="toggleLlmLogging">{{ llmLogging ? '关闭正文日志' : '开启正文日志' }}</button>
              <button class="button button-quiet" type="button" :aria-expanded="showLlmLogs" aria-controls="llm-log-viewer"
                @click="showLlmLogs = !showLlmLogs">{{ showLlmLogs ? '收起日志' : '查看日志' }}</button>
              <button class="button button-quiet" type="button" :disabled="Boolean(busy)" @click="openLlmLogFolder">打开日志目录</button>
            </div>
          </header>
          <p id="llm-log-help" class="help model-logging-help">打开后，新对话的请求和响应正文会以明文保存在本机，可能包含敏感信息。日志省略 HTTP 请求头，过长的正文会截断。关闭后仍可查看已有日志。</p>
          <LlmLogViewer v-if="showLlmLogs" id="llm-log-viewer" :desktop="desktop" />
        </section>
      </section>

      <section v-if="page === 'mcp' && !loading" class="section-content panel" aria-label="本机 MCP">
        <header class="section-heading section-heading-action">
          <div><h2>本机 MCP</h2><p>允许本机客户端调用指定资产的只读工具。</p></div>
          <button class="button" :class="mcp.enabled ? 'button-secondary' : 'button-primary'" type="button" :disabled="Boolean(busy)" @click="toggleMcp">{{ mcp.enabled ? '关闭 MCP' : '启用 MCP' }}</button>
        </header>
        <div v-if="mcp.enabled" class="mcp-content">
          <div class="endpoint"><div><span class="help"><span class="status-dot"></span>正在监听 · Streamable HTTP</span><code>{{ mcp.url }}</code></div><button class="button button-secondary" @click="copyText(mcp.url, '连接地址')">复制地址</button></div>
          <form class="app-form mcp-form" @submit.prevent="addGrant">
            <h3>授权客户端</h3>
            <fieldset :disabled="Boolean(busy)" class="bare-fieldset">
              <label>客户端名称<input v-model="grantName" required maxlength="80" placeholder="例如 MCP Inspector"></label>
              <div v-if="assets.length" class="grant-choices" aria-label="允许访问的资产">
                <label v-for="asset in assets" :key="asset.id" class="checkbox">
                  <input v-model="grantedAssets" type="checkbox" :value="asset.id" :disabled="grantedAssets.length >= 12 && !grantedAssets.includes(asset.id)" :aria-label="`授权资产 ${asset.config.name}`">{{ asset.config.name }}
                </label>
              </div>
              <p v-else class="help">先添加至少一个可授权的资产。</p>
              <button class="button button-primary" type="submit" :disabled="!grantedAssets.length || !grantName.trim()">创建授权</button>
            </fieldset>
          </form>
          <div v-if="newGrant" class="new-grant">
            <strong>令牌仅在此处显示一次。</strong><p class="help">在客户端的 Authorization 请求头中填入 Bearer 及此令牌。</p>
            <div class="token-row"><input :value="newGrant.token" readonly aria-label="客户端令牌" spellcheck="false"><button class="button button-primary" @click="copyText(newGrant.token, '令牌')">复制令牌</button><button class="button button-quiet" @click="newGrant = undefined">隐藏</button></div>
          </div>
          <div v-if="mcp.grants.length" class="grant-list">
            <h3>已授权的客户端</h3>
            <article v-for="grant in mcp.grants" :key="grant.id" class="grant-row" :aria-label="grant.name"><div><strong>{{ grant.name }}</strong><p>{{ grant.assetIds.length ? grant.assetIds.map(assetName).join('、') : '当前没有可访问的资产，请重新授权。' }}</p></div>
              <button class="button button-quiet text-danger" type="button" :disabled="Boolean(busy)" @click="revokeGrant(grant.id)">撤销授权</button>
            </article>
          </div>
        </div>
        <p v-else class="list-empty">MCP 当前已关闭。</p>
      </section>

      <section v-if="page === 'audit' && !loading" class="management-page audit-page" aria-label="执行记录">
        <div class="management-section">
          <header class="management-section-heading">
            <h2 id="audit-list-heading">执行记录</h2><small class="management-count">{{ audit.length }} 条</small>
          </header>
          <div v-if="audit.length" class="management-table-view audit-table-view" tabindex="0" role="region" aria-label="审计表格">
            <table class="management-table audit-table" aria-labelledby="audit-list-heading">
              <thead><tr><th scope="col">时间</th><th scope="col">来源</th><th scope="col">操作</th><th scope="col">资产</th><th scope="col">状态</th><th scope="col" class="cell-number">耗时</th></tr></thead>
              <tbody>
                <tr v-for="item in audit" :key="item.id">
                  <td class="cell-time">{{ timestamp.format(item.at) }}</td><td>{{ item.source }}</td>
                  <td>{{ toolLabels[item.tool] ?? item.tool }}</td><td>{{ item.assetName }}</td>
                  <td><span class="management-status" :data-tone="auditTones[item.status] ?? 'neutral'">{{ auditLabels[item.status] ?? item.status }}</span></td>
                  <td class="cell-number">{{ item.durationMs }} ms</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else class="management-empty">暂无操作记录。</p>
        </div>
      </section>
    </main>

    <dialog v-if="pendingDelete" ref="deleteDialog" class="modal panel" aria-labelledby="delete-title" @cancel.prevent="dismissDelete">
      <h2 id="delete-title">删除资产</h2>
      <p>删除「{{ pendingDelete.config.name }}」在此应用中的配置和已保存凭据？关联授权会失效。</p>
      <div class="form-actions"><button class="button button-secondary" type="button" autofocus :disabled="Boolean(busy)" @click="dismissDelete">取消</button><button class="button button-danger" type="button" :disabled="Boolean(busy)" @click="deleteAsset">确认删除</button></div>
    </dialog>
  </div>
</template>
