<script setup lang="ts">
import { nextTick, onMounted, ref, shallowRef } from 'vue'
import type { DesktopApi, LlmLogPage, LlmLogRecord } from '../shared/contracts'

const props = defineProps<{ desktop: Pick<DesktopApi, 'listLlmLogs' | 'getLlmLog'> }>()
const page = shallowRef<LlmLogPage>()
const detail = shallowRef<LlmLogRecord>()
const dialog = ref<HTMLDialogElement>()
const busy = ref(false)
const error = ref('')
const time = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })
const outcomes = {
  received: '收到响应',
  aborted: '已中断',
  'network-error': '连接失败',
  'read-error': '响应读取失败',
} satisfies Record<LlmLogRecord['outcome'], string>

async function load(number: number, refresh = false) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const snapshotId = refresh ? undefined : page.value?.snapshotId
    const result = await props.desktop.listLlmLogs({ page: number, snapshotId })
    if (result.ok) page.value = result.value
    else error.value = result.message
  } catch {
    error.value = '读取日志失败，请重试。'
  } finally {
    busy.value = false
  }
}

async function openDetail(index: number) {
  if (busy.value || !page.value) return
  busy.value = true
  error.value = ''
  try {
    const result = await props.desktop.getLlmLog({ snapshotId: page.value.snapshotId, index })
    if (!result.ok) {
      error.value = result.message
      return
    }
    detail.value = result.value
    await nextTick()
    dialog.value?.showModal()
  } catch {
    error.value = '读取日志正文失败，请重试。'
  } finally {
    busy.value = false
  }
}

onMounted(() => { void load(1) })
</script>

<template>
  <section class="log-viewer" aria-label="对话日志列表" :aria-busy="busy">
    <div class="log-toolbar">
      <p v-if="page" class="help" role="status">{{ page.total }} 条日志</p>
      <p v-else-if="busy" class="help" role="status">正在读取日志…</p>
      <button class="button button-secondary" type="button" :disabled="busy" @click="load(1, true)">刷新日志</button>
    </div>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <p v-if="page?.skipped" class="help">已跳过 {{ page.skipped }} 条损坏或未写完的记录。</p>
    <p v-if="page && !page.total" class="help">还没有保存的对话日志。</p>
    <template v-if="page?.items.length">
      <div class="log-table management-table-view" tabindex="0" role="region" aria-label="日志表格">
        <table class="management-table" aria-label="LLM 日志记录">
          <thead><tr><th scope="col">请求时间</th><th scope="col">HTTP 状态</th><th scope="col">结果</th><th scope="col" class="cell-number">耗时</th><th scope="col">正文</th></tr></thead>
          <tbody>
            <tr v-for="item in page.items" :key="item.index">
              <td class="cell-time">{{ time.format(new Date(item.startedAt)) }}</td>
              <td class="cell-time">{{ item.status ?? '无' }}</td>
              <td><span class="management-status" :data-tone="item.outcome === 'received' ? 'neutral' : item.outcome === 'aborted' ? 'warning' : 'danger'">{{ outcomes[item.outcome] }}</span></td>
              <td class="cell-number">{{ item.durationMs }} ms</td>
              <td><button class="button button-quiet" type="button" :disabled="busy" @click="openDetail(item.index)">查看正文</button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="log-pagination" aria-label="日志分页" role="group">
        <button class="button button-secondary" type="button" :disabled="busy || page.page === 1" @click="load(page.page - 1)">上一页</button>
        <span class="help" aria-live="polite">第 {{ page.page }} 页 / 共 {{ page.pageCount }} 页</span>
        <button class="button button-secondary" type="button" :disabled="busy || page.page === page.pageCount" @click="load(page.page + 1)">下一页</button>
      </div>
    </template>

    <dialog ref="dialog" class="log-dialog modal panel" aria-labelledby="llm-log-detail-heading" @close="detail = undefined">
      <header class="log-toolbar">
        <h3 id="llm-log-detail-heading">日志正文</h3>
        <form method="dialog"><button class="button button-secondary" type="submit">关闭</button></form>
      </header>
      <template v-if="detail">
        <dl class="log-identifiers">
          <dt>会话 ID</dt><dd><code>{{ detail.conversationId }}</code></dd>
          <dt>运行 ID</dt><dd><code>{{ detail.runId }}</code></dd>
        </dl>
        <h4>请求正文</h4>
        <p v-if="detail.request.truncated" class="help">请求正文已截断。</p>
        <pre v-if="detail.request.body" tabindex="0">{{ detail.request.body }}</pre>
        <p v-else class="help">请求正文为空。</p>
        <h4>响应正文</h4>
        <p v-if="detail.response?.truncated" class="help">响应正文已截断。</p>
        <pre v-if="detail.response?.body" tabindex="0">{{ detail.response.body }}</pre>
        <p v-else class="help">{{ detail.response ? '响应正文为空。' : '未收到响应正文。' }}</p>
      </template>
    </dialog>
  </section>
</template>

<style scoped>
.log-viewer { display: grid; gap: 10px; margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--line); }
.log-toolbar, .log-pagination { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.log-toolbar { justify-content: space-between; }
.log-toolbar > .button { margin-left: auto; }
.log-pagination { justify-content: flex-end; }
.log-table { overflow-x: auto; }
.log-table .button { padding: 3px 8px; min-height: 29px; }
.log-dialog { width: min(760px, calc(100vw - 32px)); max-height: calc(100vh - 32px); color: var(--ink); }
.log-dialog .log-toolbar { margin-bottom: 12px; }
.log-dialog h4 { margin: 10px 0 5px; font-size: 13px; }
.log-dialog pre { max-height: 30vh; overflow: auto; padding: 9px; background: var(--rail); border: 1px solid var(--line); border-radius: 4px; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
.log-identifiers { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 10px; font-size: 12px; }
.log-identifiers dd { margin: 0; }
</style>
