<script setup lang="ts">
import { ref } from 'vue'
import { assetInput, type Asset, type AssetConfig, type AssetInput } from '../shared/contracts'
import { kindLabels } from './labels'

const props = defineProps<{ asset?: Asset; busy: boolean }>()
const emit = defineEmits<{ save: [value: AssetInput]; close: [] }>()

function newConfig(kind: AssetConfig['kind']): AssetConfig {
  const common = { name: '', host: '', environment: 'test' } as const
  const sql = { username: '', database: '', tls: true, table: '', filterColumn: '', resultColumn: '' }
  switch (kind) {
    case 'postgres': return { ...common, ...sql, kind, port: 5432, schemaName: 'public' }
    case 'mysql': return { ...common, ...sql, kind, port: 3306 }
    case 'redis': return {
      ...common, kind, port: 6379, tls: true, username: '', database: 0,
      key: '', valueField: 'version', writePrefix: '', writeUsername: '',
    }
    case 'ssh': return { ...common, kind, port: 22, username: '', fingerprint: '', logPath: '' }
  }
}

const config = ref<AssetConfig>(props.asset ? { ...props.asset.config } : newConfig('postgres'))
const secret = ref('')
const writeSecret = ref('')
const passphrase = ref('')
const formError = ref('')

function changeKind(event: Event) {
  if (!(event.target instanceof HTMLSelectElement)) return
  const kind = event.target.value
  if (kind !== 'postgres' && kind !== 'mysql' && kind !== 'redis' && kind !== 'ssh') return
  const { name, host, environment } = config.value
  config.value = { ...newConfig(kind), name, host, environment }
  secret.value = ''
  writeSecret.value = ''
  passphrase.value = ''
  formError.value = ''
}

function save() {
  const value = { ...config.value }
  if (value.kind === 'redis' && value.environment === 'production') {
    value.writePrefix = ''
    value.writeUsername = ''
  }
  const parsed = assetInput.safeParse({
    id: props.asset?.id,
    config: value,
    secret: secret.value || undefined,
    writeSecret: value.kind === 'redis' && value.environment !== 'production' ? writeSecret.value || undefined : undefined,
    passphrase: value.kind === 'ssh' ? passphrase.value || undefined : undefined,
  })
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    formError.value = issue?.message ? `请检查连接配置。${issue.message}` : '请检查连接配置。'
    return
  }
  if (value.kind === 'redis' && Boolean(value.writePrefix) !== Boolean(value.writeUsername)) {
    formError.value = '启用缓存失效前，请同时填写允许失效的键前缀和独立写账号。'
    return
  }
  formError.value = ''
  emit('save', parsed.data)
}
</script>

<template>
  <form class="app-form asset-form" aria-label="资产配置" @submit.prevent="save">
    <div class="form-heading">
      <h2>{{ asset ? '编辑资产' : '添加资产' }}</h2>
      <button class="button button-quiet" type="button" :disabled="busy" @click="emit('close')">取消</button>
    </div>
    <fieldset :disabled="busy" class="bare-fieldset">
      <div class="form-grid">
        <label>资产类型
          <select aria-label="资产类型" :value="config.kind" :disabled="Boolean(asset)" @change="changeKind">
            <option v-for="(label, kind) in kindLabels" :key="kind" :value="kind">{{ label }}</option>
          </select>
        </label>
        <label>资产名称<input v-model="config.name" required maxlength="80" placeholder="例如 测试配置库"></label>
        <label>环境
          <select v-model="config.environment" aria-label="环境">
            <option value="development">开发</option><option value="test">测试</option><option value="production">生产</option>
          </select>
        </label>
        <label>主机<input v-model="config.host" required placeholder="127.0.0.1" spellcheck="false"></label>
        <label>端口<input v-model.number="config.port" type="number" required min="1" max="65535"></label>
        <label>用户名<input v-model="config.username" :required="config.kind !== 'redis'" autocomplete="off"></label>
        <template v-if="config.kind === 'postgres' || config.kind === 'mysql'">
          <label>数据库<input v-model="config.database" required spellcheck="false"></label>
          <label v-if="config.kind === 'postgres'">Schema<input v-model="config.schemaName" required spellcheck="false"></label>
        </template>
        <label v-if="config.kind === 'redis'">数据库编号<input v-model.number="config.database" type="number" required min="0" max="15"></label>
        <label v-if="config.kind !== 'ssh'" class="checkbox inline-field"><input v-model="config.tls" type="checkbox">使用 TLS</label>
        <label v-if="config.kind !== 'ssh'" class="span-2">密码
          <input v-model="secret" type="password" autocomplete="new-password" :placeholder="asset?.hasSecret ? '已保存，留空保留' : '连接密码'">
        </label>
        <template v-else>
          <label class="span-2">主机指纹<input v-model="config.fingerprint" required spellcheck="false" placeholder="SHA256:…"></label>
          <label class="span-2">SSH 私钥
            <textarea v-model="secret" class="secret-input" :required="!asset?.hasSecret" autocomplete="off" spellcheck="false" rows="3" :placeholder="asset?.hasSecret ? '已保存，留空保留' : '粘贴私钥内容'" />
          </label>
          <label>私钥口令<input v-model="passphrase" type="password" autocomplete="new-password" placeholder="可选"></label>
        </template>
      </div>
      <div class="form-section">
        <h3>排障配置</h3>
        <p v-if="config.kind === 'postgres' || config.kind === 'mysql'" class="help">使用只读账号。助手仅通过过滤字段按值查找，并读取指定结果字段。</p>
        <p v-else-if="config.kind === 'redis'" class="help">助手只读取登记键的类型、TTL 和一个 JSON 字段。</p>
        <p v-else class="help">助手通过只读 SFTP 从固定路径读取结构化服务日志。请从可信来源核对主机指纹。</p>
        <div class="form-grid">
          <template v-if="config.kind === 'postgres' || config.kind === 'mysql'">
            <label>表名<input v-model="config.table" required spellcheck="false" placeholder="app_config"></label>
            <label>过滤字段<input v-model="config.filterColumn" required spellcheck="false" placeholder="config_id"></label>
            <label>结果字段<input v-model="config.resultColumn" required spellcheck="false" placeholder="version"></label>
          </template>
          <template v-else-if="config.kind === 'redis'">
            <label>缓存键<input v-model="config.key" required spellcheck="false" placeholder="cache:test:config"></label>
            <label>结果字段<input v-model="config.valueField" required spellcheck="false" placeholder="version"></label>
          </template>
          <label v-else class="span-2">日志路径<input v-model="config.logPath" required spellcheck="false" placeholder="/var/log/app/events.jsonl"></label>
        </div>
      </div>
      <div v-if="config.kind === 'redis' && config.environment !== 'production'" class="form-section">
        <h3>经确认的缓存失效 <span class="muted">可选</span></h3>
        <p class="help">填写独立 Redis ACL 写账号。保持以下内容为空时，仅开放只读工具。</p>
        <div class="form-grid">
          <label>允许失效的键前缀<input v-model="config.writePrefix" spellcheck="false" placeholder="cache:test:"></label>
          <label>写用户名<input v-model="config.writeUsername" autocomplete="off"></label>
          <label>写密码
            <input v-model="writeSecret" type="password" autocomplete="new-password" :placeholder="asset?.hasWriteSecret ? '已保存，留空保留' : '独立写凭据'">
          </label>
        </div>
      </div>
      <p v-if="formError" role="alert" class="form-error">{{ formError }}</p>
      <div class="form-actions"><button class="button button-primary" type="submit">{{ busy ? '正在保存…' : '保存资产' }}</button></div>
    </fieldset>
  </form>
</template>
