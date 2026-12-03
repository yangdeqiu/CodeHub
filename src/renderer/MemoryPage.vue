<script setup lang="ts">
import { onMounted, ref, shallowRef } from 'vue'
import type { ActionResult, MemoryItem, MemoryState, ModelSettings } from '../shared/contracts'

defineProps<{ model: ModelSettings | null }>()
const emit = defineEmits<{ openSource: [conversationId: string] }>()
const desktop = window.codehub
const memory = shallowRef<MemoryState>()
const busy = ref(false)
const error = ref('')
const editing = ref<{ id: string; revision: number; text: string }>()
const deleting = ref<string>()
const categoryLabels = { preference: '偏好', term: '术语', convention: '约定' }
const dates = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' })

async function update(action: () => Promise<ActionResult<MemoryState>>) {
  if (busy.value) return false
  busy.value = true
  error.value = ''
  try {
    const result = await action()
    if (result.ok) {
      memory.value = result.value
      return true
    }
    error.value = result.message
    return false
  } catch {
    error.value = '读取或更新全局记忆失败，请重试。'
    return false
  } finally {
    busy.value = false
  }
}

function refresh() {
  void update(() => desktop.memory())
}
onMounted(refresh)

function setEnabled(enabled: boolean, approveModel?: true) {
  void update(() => desktop.setMemory({ enabled, approveModel }))
}

function edit(item: MemoryItem) {
  deleting.value = undefined
  editing.value = { id: item.id, revision: item.revision, text: item.text }
}

async function save() {
  const draft = editing.value
  if (!draft?.text.trim()) return
  const accepted = await update(() => desktop.editMemory({ ...draft, text: draft.text.trim() }))
  if (accepted) editing.value = undefined
}

function requestDelete(id: string) {
  editing.value = undefined
  deleting.value = id
}

async function remove(id: string) {
  if (await update(() => desktop.deleteMemory(id))) deleting.value = undefined
}
</script>

<template>
  <section class="management-page memory-page" aria-label="全局记忆">
    <section class="management-section" aria-labelledby="memory-sharing-title">
      <header class="management-section-heading section-heading-action">
        <div>
          <div class="memory-sharing-title">
            <h2 id="memory-sharing-title">会话间共享</h2>
            <template v-if="memory">
              <span v-if="!memory.enabled" class="management-status" data-tone="neutral">已暂停</span>
              <span v-else-if="!model" class="management-status" data-tone="neutral">未配置模型</span>
              <span v-else-if="memory.modelAllowed" class="management-status" data-tone="positive">可用</span>
              <span v-else class="management-status" data-tone="warning">待授权</span>
            </template>
          </div>
          <p>只从你明确表达的长期偏好、项目术语和约定中整理。相关条目会随问题发给已授权的模型。</p>
        </div>
        <div v-if="memory" class="row-actions">
          <button type="button" class="button button-quiet" :disabled="busy" @click="refresh">刷新</button>
          <button v-if="memory.enabled" type="button" class="button button-secondary" :disabled="busy" @click="setEnabled(false)">暂停共享</button>
          <button v-else type="button" class="button button-primary" :disabled="busy" @click="setEnabled(true)">恢复共享</button>
        </div>
      </header>
      <div v-if="memory?.enabled && !memory.modelAllowed && model" class="memory-permission">
        <p>授权后，相关条目会发给当前配置的模型 <strong>{{ model.model }}</strong>（{{ model.baseURL }}）。</p>
        <button type="button" class="button button-secondary" :disabled="busy" @click="setEnabled(true, true)">允许当前模型使用记忆</button>
      </div>
      <p v-else-if="memory && !memory.enabled" class="memory-state help">共享已暂停，已保存的条目仍可编辑和删除。</p>
      <p v-if="!memory && busy" class="list-empty" role="status">正在读取全局记忆…</p>
    </section>

    <div v-if="error" class="notice notice-error memory-notice" role="alert">
      <span>{{ error }}</span>
      <button type="button" class="button button-quiet" :disabled="busy" @click="refresh">重新读取</button>
    </div>

    <section v-if="memory" class="management-section" aria-labelledby="memory-items-title">
      <header class="management-section-heading section-heading-action">
        <h2 id="memory-items-title">已保存的记忆</h2>
        <small v-if="memory.items.length" class="management-count">{{ memory.items.length }} 条</small>
      </header>
      <p v-if="!memory.items.length" class="list-empty">还没有全局记忆。长期信息会在排障对话后自动整理。</p>
      <div v-else class="memory-list">
        <article v-for="item in memory.items" :key="item.id" class="memory-item">
          <div class="memory-item-heading">
            <div><h3>{{ item.key }}</h3><small class="muted">{{ categoryLabels[item.category] }} · {{ dates.format(item.updatedAt) }}</small></div>
            <div v-if="editing?.id !== item.id && deleting !== item.id" class="row-actions">
              <button type="button" class="button button-quiet" :aria-label="`编辑 ${item.key}`" :disabled="busy" @click="edit(item)">编辑</button>
              <button type="button" class="button button-quiet text-danger" :aria-label="`删除 ${item.key}`" :disabled="busy" @click="requestDelete(item.id)">删除</button>
            </div>
          </div>
          <form v-if="editing?.id === item.id" @submit.prevent="save">
            <label class="memory-editor">记忆内容<textarea v-model="editing.text" rows="3" maxlength="240" required :disabled="busy" /></label>
            <div class="form-actions">
              <button type="button" class="button button-quiet" :disabled="busy" @click="editing = undefined">取消</button>
              <button type="submit" class="button button-primary" :disabled="busy || !editing.text.trim()">保存记忆</button>
            </div>
          </form>
          <p v-else class="memory-text">{{ item.text }}</p>
          <div v-if="deleting === item.id" class="memory-permission">
            <p>删除这条全局记忆？</p>
            <div class="row-actions">
              <button type="button" class="button button-quiet" :disabled="busy" @click="deleting = undefined">取消</button>
              <button type="button" class="button button-danger" :disabled="busy" @click="remove(item.id)">确认删除</button>
            </div>
          </div>
          <details class="memory-source">
            <summary>查看来源</summary>
            <blockquote>{{ item.source.quote }}</blockquote>
            <button type="button" class="button button-quiet" @click="emit('openSource', item.source.conversationId)">打开原会话</button>
          </details>
        </article>
      </div>
    </section>
  </section>
</template>
