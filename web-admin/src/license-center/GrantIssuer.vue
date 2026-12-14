<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { quotaLabel, type Grant, type Issuance, type LicensePackage } from './types'

const props = defineProps<{
  packages: LicensePackage[]
  enterprisePackages?: LicensePackage[]
  initialMode: string
  busy: boolean
  error: string
}>()
const emit = defineEmits<{ close: []; issue: [input: Issuance] }>()
const dialog = ref<HTMLDialogElement | null>(null)
const form = reactive({
  offline: false, name: '', domain: '', expiresAt: '',
  mode: (props.initialMode === 'enterprise' || !props.packages.length ? 'enterprise'
    : props.initialMode === 'custom' ? 'custom' : 'fixed') as Grant['modelMode'],
  packageId: '',
})
const enterprise = computed(() => form.mode === 'enterprise')
const catalog = computed(() => enterprise.value ? props.enterprisePackages ?? [] : props.packages)
const selected = computed(() => catalog.value.find(item => item.id === form.packageId))
watch(catalog, rows => { form.packageId = rows[0]?.id ?? '' }, { immediate: true })
onMounted(() => dialog.value?.showModal())
function trial() {
  const target = new Date(Date.now() + 30 * 86400000)
  form.expiresAt = new Date(target.getTime() - target.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}
function submit() {
  if (!selected.value || props.busy) return
  emit('issue', {
    ...(enterprise.value && form.offline ? { offline: true } : {}),
    name: form.name.trim(), domain: form.domain.trim(), modelMode: form.mode,
    packageId: selected.value.id, packageVersion: selected.value.version,
    expiresAt: form.expiresAt ? new Date(form.expiresAt).toISOString() : null,
  })
}
</script>

<template>
  <dialog ref="dialog" class="grant-dialog issue-dialog" aria-labelledby="issue-title" @cancel.prevent="!busy && emit('close')">
    <div class="section-heading">
      <div><h2 id="issue-title">签发授权</h2><p>请核对部署域名。授权签发后不能在个人版与企业版之间转换。</p></div>
      <button :disabled="busy" @click="emit('close')">关闭</button>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <form @submit.prevent="submit">
      <fieldset class="grid package-controls" :disabled="busy">
        <label>授权模式
          <select v-model="form.mode" aria-label="授权模式">
            <option value="fixed">个人版 · 固定 OKPA API</option>
            <option value="custom">个人版 · 自定义服务商</option>
            <option v-if="enterprisePackages" value="enterprise">企业版</option>
          </select>
        </label>
        <label>功能套餐
          <select v-model="form.packageId" aria-label="功能套餐" required>
            <option v-for="item in catalog" :key="item.id" :value="item.id">{{ item.name }}</option>
          </select>
        </label>
        <label>{{ enterprise ? '企业名称' : '代理名称' }}<input v-model="form.name" required maxlength="120" /></label>
        <label v-if="enterprise">授权方式<select v-model="form.offline"><option :value="false">半离线（默认）</option><option :value="true">完全离线 · 通过文件授权</option></select></label>
        <label>部署域名<input v-model="form.domain" type="url" placeholder="https://agent.example.com" required /></label>
        <label>到期时间（留空不限期）<input v-model="form.expiresAt" type="datetime-local" :required="enterprise && form.offline" /></label>
        <div class="shortcuts"><button type="button" @click="trial">设为 30 天</button><button type="button" @click="form.expiresAt=''">不限期</button></div>
      </fieldset>
      <p v-if="!selected" class="error">请先在「套餐配置」中创建该版本的套餐。</p>
      <p v-else-if="enterprise" class="notice">
        企业项目 {{ quotaLabel(selected.quotas.projects) }} · 累计构建 {{ quotaLabel(selected.quotas.builds) }} · 每家企业员工上限 {{ selected.quotas.seats?.value ?? '未设置' }}。
        只适用于企业管理后台及企业客户端。填写 HTTP 或 HTTPS 根地址，支持 IP 和端口。明文 HTTP 仅用于受保护网络。
      </p>
      <div class="dialog-actions"><button class="primary" :disabled="busy || !selected">签发并生成接入信息</button></div>
    </form>
  </dialog>
</template>

<style scoped>
.shortcuts { display: flex; gap: 10px; flex-wrap: wrap; }
.notice { margin: 18px 0 0; font-size: 13px; line-height: 1.7; }
</style>
