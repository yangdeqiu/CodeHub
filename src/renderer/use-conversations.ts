import { computed, ref, shallowRef } from 'vue'
import type { ActionResult, ChatUpdate, Conversation, DesktopApi, StartedRun } from '../shared/contracts'

const activeConversationKey = 'codehub.activeConversation'

function streamKey(update: ChatUpdate): string {
  return update.event.kind === 'text' ? `${update.event.runId}:${update.event.step ?? 0}` : ''
}

export function useConversations(desktop: DesktopApi, reportError: (message: string) => void) {
  const conversations = shallowRef<Conversation[]>([])
  const conversation = shallowRef<Conversation>()
  const conversationId = ref<string>()
  const activeRun = shallowRef<StartedRun | null>(null)
  const events = shallowRef<ChatUpdate[]>([])
  const lastRunUpdates = shallowRef<ChatUpdate[]>([])
  const archivedList = ref(false)
  const listBefore = ref<number>()
  const historyBefore = ref<number>()
  const loadingList = ref(false)
  const loadingConversation = ref(false)
  const loadingOlder = ref(false)
  let opening = 0
  let listRequest = 0
  let listPageLoaded = false
  let activeChanged = false

  async function read<T>(request: () => Promise<ActionResult<T>>): Promise<T> {
    const result = await request()
    if (!result.ok) throw new Error(result.message)
    return result.value
  }

  function report(error: unknown) {
    reportError(error instanceof Error ? error.message : '读取会话失败，请重试。')
  }

  function mergeConversations(incoming: Conversation[]) {
    const merged = new Map(conversations.value.map(item => [item.id, item]))
    for (const item of incoming) {
      if (item.archived !== archivedList.value) continue
      if ((merged.get(item.id)?.lastTurn ?? 0) <= item.lastTurn) merged.set(item.id, item)
    }
    conversations.value = [...merged.values()].sort((left, right) => right.lastTurn - left.lastTurn)
  }

  async function list(older = false) {
    const before = older ? listBefore.value : undefined
    if (older && (!before || loadingList.value)) return
    const request = ++listRequest
    loadingList.value = true
    try {
      const page = await read(() => desktop.listConversations({ before, archived: archivedList.value }))
      if (request !== listRequest) return
      if (older || !listPageLoaded) listBefore.value = page.nextBefore
      listPageLoaded = true
      mergeConversations(page.items)
    } catch (error) {
      if (request === listRequest) report(error)
    } finally {
      if (request === listRequest) loadingList.value = false
    }
  }

  function resetList() {
    conversations.value = []
    listBefore.value = undefined
    listPageLoaded = false
    return list()
  }

  function showList(archived: boolean) {
    if (archived === archivedList.value) return
    archivedList.value = archived
    return resetList()
  }

  async function updateArchive(changed: Conversation) {
    if (conversation.value?.id === changed.id) {
      conversation.value = changed
      archivedList.value = changed.archived
    }
    await resetList()
  }

  function replaceView(id: string | undefined) {
    const request = ++opening
    conversationId.value = id
    conversation.value = undefined
    events.value = []
    historyBefore.value = undefined
    loadingOlder.value = false
    loadingConversation.value = Boolean(id)
    return request
  }

  function remember(id: string | undefined) {
    try {
      localStorage.setItem(activeConversationKey, id ?? '')
    } catch {
      // 不支持本地偏好的页面仍可在运行期间切换会话。
    }
  }

  async function openConversation(id: string) {
    if (id === conversationId.value && conversation.value) {
      void showList(conversation.value.archived)
      return
    }
    const filterAtOpen = archivedList.value
    const request = replaceView(id)
    try {
      const page = await read(() => desktop.loadConversation({ conversationId: id }))
      if (request !== opening) return
      conversation.value = page.conversation
      if (filterAtOpen === archivedList.value && page.conversation.archived !== archivedList.value) {
        void showList(page.conversation.archived)
      } else mergeConversations([page.conversation])
      events.value = [...page.events, ...events.value]
      historyBefore.value = page.nextBefore
      remember(id)
    } catch (error) {
      if (request === opening) {
        replaceView(undefined)
        report(error)
      }
    } finally {
      if (request === opening) loadingConversation.value = false
    }
  }

  async function initialize(initialRun: StartedRun | null) {
    if (!activeChanged) activeRun.value = initialRun
    await list()
    let id: string | null = null
    try {
      id = localStorage.getItem(activeConversationKey)
    } catch {
      // 本地偏好不可用时打开最近会话。
    }
    const restored = id ?? activeRun.value?.conversationId ?? conversations.value[0]?.id
    if (restored) await openConversation(restored)
  }

  function newConversation() {
    void showList(false)
    replaceView(undefined)
    remember(undefined)
  }

  async function olderMessages() {
    const id = conversationId.value
    const before = historyBefore.value
    if (!id || !before || loadingOlder.value) return
    const request = opening
    loadingOlder.value = true
    try {
      const page = await read(() => desktop.loadConversation({ conversationId: id, before }))
      if (request !== opening) return
      events.value = [...page.events, ...events.value]
      historyBefore.value = page.nextBefore
    } catch (error) {
      if (request === opening) report(error)
    } finally {
      if (request === opening) loadingOlder.value = false
    }
  }

  function consume(update: ChatUpdate) {
    const { conversationId: id, event, seq } = update
    if (event.kind === 'started') {
      activeChanged = true
      activeRun.value = { conversationId: id, runId: event.runId }
      lastRunUpdates.value = []
      if (!archivedList.value) void list()
    } else if (event.kind === 'finished') {
      activeChanged = true
      if (activeRun.value?.runId === event.runId) activeRun.value = null
      if (!archivedList.value) void list()
    }
    const current = lastRunUpdates.value
    if (seq !== null) {
      lastRunUpdates.value = [...current.filter(item => item.seq !== null || streamKey(item) !== streamKey(update)), update]
      if (id === conversationId.value) events.value = [...events.value, update]
      return
    }
    if (event.kind !== 'text') return
    const key = streamKey(update)
    const previous = current.find(item => streamKey(item) === key)
    if (previous && (previous.seq !== null || previous.event.kind !== 'text')) return
    const delta = previous?.event.kind === 'text' ? previous.event.delta + event.delta : event.delta
    const preview = { ...update, event: { ...event, delta } }
    lastRunUpdates.value = [...current.filter(item => streamKey(item) !== key), preview]
  }

  const updates = computed(() => {
    const durable = new Map<number, ChatUpdate>()
    const previews: ChatUpdate[] = []
    for (const update of [...events.value, ...lastRunUpdates.value]) {
      if (update.conversationId !== conversationId.value) continue
      if (update.seq === null) previews.push(update)
      else durable.set(update.seq, update)
    }
    const committed = [...durable.values()].sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0))
    const committedText = new Set(committed.filter(item => item.event.kind === 'text').map(streamKey))
    return [...committed, ...previews.filter(item => !committedText.has(streamKey(item)))]
  })

  async function started(run: StartedRun, atView: number) {
    if (atView === opening && (run.conversationId !== conversationId.value || !conversation.value)) {
      await openConversation(run.conversationId)
    }
  }

  return {
    conversations, conversation, conversationId, activeRun, updates, archivedList, listBefore, historyBefore,
    loadingList, loadingConversation, loadingOlder, list, initialize, openConversation, newConversation,
    showList, updateArchive, olderMessages, consume, started, viewVersion: () => opening,
  }
}
