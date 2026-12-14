<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { KeyRound, ShieldCheck, SlidersHorizontal, Plus, Search, RotateCcw, UserRound, LockKeyhole, ArrowRight } from '@lucide/vue'
import CenterLayout from './CenterLayout.vue'
import AccountSettings, { type OperatorProfile } from './AccountSettings.vue'
import GrantIssuer from './GrantIssuer.vue'
import PackageEditor from './PackageEditor.vue'
import OnboardingDelivery from './OnboardingDelivery.vue'
import GrantChangePreview from './GrantChangePreview.vue'
import { modeLabel, packageLabel, statusLabel, type CapabilityGroup, type ChangePreview, type Grant, type Issuance, type LicensePackage, quotaLabel } from './types'
type State = { enterprise?: { packages: LicensePackage[]; capabilityGroups: CapabilityGroup[] }; grants: Grant[]; packages: LicensePackage[]; capabilityGroups: CapabilityGroup[]; notices: { id: string; grantId: string; grantName?: string; cancelledAt?: number; days: number; expiresAt: string; deliveredAt?: number; lastError?: string }[]; audit: { id: string; event: string; actor: string; target: string; at: number; eventLabel: string; actorLabel: string; targetLabel: string; description: string }[] }
const delivery = ref<{ text: string; expiresAt: number; enterprise: boolean } | null>(null)
const profile = ref<OperatorProfile | null>(null)
const token = ref(''), busy = ref(false), error = ref(''), success = ref(''), secretResult = ref(''), page = ref('grants')
const state = ref<State>({ grants: [], packages: [], capabilityGroups: [], audit: [], notices: [] }), login = reactive({ username: '', password: '', code: '', challengeId: '', captchaAnswer: '' })
const loginMode = ref<'' | 'totp' | 'captcha'>(''), captchaImage = ref('')
const modeFilter = ref('all')
const packageMode = ref<'personal' | 'enterprise'>('personal')
const catalog = (mode: string) => mode === 'enterprise' ? state.value.enterprise ?? { packages: [], capabilityGroups: [] } : state.value
const packageBase = computed(() => packageMode.value === 'enterprise' ? '/enterprise/packages' : '/packages')
const selected = ref<Grant | null>(null), change = reactive({ status: 'enabled', expiresAt: '', modelMode: 'fixed', packageKey: '', neverExpires: false }), managementDialog = ref<HTMLDialogElement | null>(null)
const impact = ref<ChangePreview | null>(null), pendingPatch = ref<Record<string, unknown>>({})
watch(change, () => { impact.value = null; pendingPatch.value = {} }, { deep: true, flush: 'sync' })
watch(selected, async grant => { if (grant) { await nextTick(); managementDialog.value?.showModal() } })
const showIssue = ref(false), search = ref(''), statusFilter = ref('all')

const visibleGrants = computed(() => state.value.grants.filter(g => { const status = g.status === 'enabled' && g.expiresAt && Date.parse(g.expiresAt) <= Date.now() ? 'expired' : g.status; return (modeFilter.value === 'all' || modeFilter.value === g.modelMode) && (statusFilter.value === 'all' || status === statusFilter.value) && `${g.name} ${g.id} ${g.domain}`.toLowerCase().includes(search.value.trim().toLowerCase()) }))
const rowAction = ref<{ grant: Grant; type: 'suspend' | 'enable' | 'delete' } | null>(null), actionDialog = ref<HTMLDialogElement | null>(null)
watch(rowAction, async action => { if (action) { await nextTick(); actionDialog.value?.showModal() } })
const migration = reactive({ instanceId: '', domain: '', overlapHours: 0 })
const counts = computed(() => ({ total: state.value.grants.length, enabled: state.value.grants.filter(g => g.status === 'enabled' && (!g.expiresAt || Date.parse(g.expiresAt) > Date.now())).length, enterprise: state.value.grants.filter(g => g.modelMode === 'enterprise').length }))
async function request<T>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<T> {
  const response = await fetch('/api/license-center/v1/operator' + path, { method, redirect: 'error', headers: { 'Content-Type': 'application/json', ...(token.value ? { Authorization: `Bearer ${token.value}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15000) })
  const payload = await response.json(); if (!response.ok || payload.success === false) { if (response.status === 401 && path !== '/login' && token.value) { token.value = ''; profile.value = null; await refreshLoginChallenge().catch(() => {}) }; throw new Error(payload.error || payload.code || '请求失败') } return payload.data as T
}
async function run(work: () => Promise<void>) { busy.value = true; error.value = ''; success.value = ''; try { await work() } catch (e) { error.value = e instanceof Error ? e.message : '操作失败' } finally { busy.value = false } }
async function load() { const [data, me] = await Promise.all([request<State>('/state'), request<OperatorProfile>('/me')]); state.value = data; profile.value = me }
async function refreshLoginChallenge() { const challenge = await request<{ mode: 'totp' | 'captcha'; challengeId?: string; imageDataUrl?: string }>('/login-challenge'); loginMode.value = challenge.mode; login.challengeId = challenge.challengeId || ''; login.captchaAnswer = ''; captchaImage.value = challenge.imageDataUrl || '' }
async function signIn() { await run(async () => { try { const result = await request<{ token: string }>('/login', login); token.value = result.token; login.password = ''; login.code = ''; login.captchaAnswer = ''; page.value = 'grants'; await load() } finally { if (!token.value) await refreshLoginChallenge().catch(() => {}) } }) }
async function passwordChanged() { token.value = ''; profile.value = null; selected.value = null; rowAction.value = null; secretResult.value = ''; page.value = 'grants'; await refreshLoginChallenge(); success.value = '密码已修改，请使用新密码重新登录。' }
async function signOut() { await run(async () => { try { await request('/logout', {}) } finally { token.value = ''; profile.value = null; page.value = 'grants'; secretResult.value = ''; selected.value = null; await refreshLoginChallenge() } }) }
onMounted(() => { void run(refreshLoginChallenge) })
function packageInput(key: string) { const at = key.lastIndexOf(':'); return { packageId: key.slice(0, at), packageVersion: Number(key.slice(at + 1)) } }
watch(token, value => {
  if (value) return
  delivery.value = null
  selected.value = null
  showIssue.value = false
  secretResult.value = ''
  rowAction.value = null
  modeFilter.value = 'all'
  packageMode.value = 'personal'
  state.value = { grants: [], packages: [], capabilityGroups: [], audit: [], notices: [] }
})
function offline(grant: Grant, event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || !confirm('签发后绑定此离线实例，无法远程撤销已导出的文件。请确认地址、期限和席位。')) return
  void run(async () => {
    if(file.size > 8192) throw new Error('申请文件过大')
    const data = await request<{certificate:string}>('/grants/'+encodeURIComponent(grant.id)+'/offline',JSON.parse(await file.text()))
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([data.certificate]))
    link.download = grant.id+'.ylic'
    link.click()
    setTimeout(()=>URL.revokeObjectURL(link.href),1000)
    await load()
  })
}
async function deliver(grant: Grant) {
  const response = await request<{ text: string; expiresAt: number }>('/grants/'+encodeURIComponent(grant.id)+'/onboarding', {})
  delivery.value = { ...response, enterprise: grant.modelMode === 'enterprise' }
  secretResult.value = ''
}
async function createGrant(input: Issuance) {
  await run(async () => {
    const { grant } = await request<{ grant: Grant }>('/grants', input)
    showIssue.value = false
    search.value = ''
    modeFilter.value = input.modelMode
    statusFilter.value = 'all'
    await load()
    if (grant.offline) success.value='请在部署绑定栏导入 .yreq 申请文件'
    else await deliver(grant)
  })
}
function edit(g: Grant) { error.value = ''; selected.value = g; impact.value = null; change.status = g.status; change.expiresAt = ''; change.neverExpires = false; change.modelMode = g.modelMode; change.packageKey = `${g.packageId}:${catalog(g.modelMode).packages.find(p => p.id === g.packageId)?.version || g.packageVersion}`; migration.domain = g.domain; migration.instanceId = ''; migration.overlapHours = 0 }
function closeManagement() { if (!busy.value) selected.value = null }
async function previewChange() { await run(async () => { if (!selected.value) return; pendingPatch.value = { expectedVersion: selected.value.version, status: change.status, modelMode: change.modelMode, ...packageInput(change.packageKey), ...(change.neverExpires ? { expiresAt: null } : change.expiresAt ? { expiresAt: new Date(change.expiresAt).toISOString() } : {}) }; impact.value = await request(`/grants/${encodeURIComponent(selected.value.id)}/preview`, pendingPatch.value) }) }
async function applyChange() { await run(async () => { if (!selected.value || !impact.value) return; const name = selected.value.name; await request(`/grants/${encodeURIComponent(selected.value.id)}`, { ...pendingPatch.value, previewDigest: impact.value.previewDigest }, 'PATCH'); selected.value = null; impact.value = null; await load(); success.value = `${name}的授权变更已保存，在线管理后台将在下一次同步时更新（通常60秒内）。` }) }
async function rotate() { await run(async () => { if (!selected.value) return; const result = await request<{ credential: string }>(`/grants/${encodeURIComponent(selected.value.id)}/rotate`, { ...migration, expectedVersion: selected.value.version }); secretResult.value = result.credential; selected.value = null; await load() }) }
async function completeMigration() { await run(async () => { if (!selected.value) return; await request(`/grants/${encodeURIComponent(selected.value.id)}/migration/complete`, { expectedVersion: selected.value.version }); selected.value = null; await load() }) }
async function savePackage(input: LicensePackage, existing: boolean) { await run(async () => { const result = await request<{affectedGrants?:number}>(existing ? `${packageBase.value}/${encodeURIComponent(input.id)}` : packageBase.value, { ...input, expectedVersion: input.version }, existing ? 'PATCH' : 'POST'); await load(); success.value = existing ? `“${input.name}”已保存，已更新${result.affectedGrants || 0}个授权，在线实例通常60秒内同步。` : `“${input.name}”已创建。` }) }
async function removePackage(input: LicensePackage) { await run(async () => { await request(`${packageBase.value}/${encodeURIComponent(input.id)}`, { expectedVersion: input.version }, 'DELETE'); await load(); success.value = `“${input.name}”已删除，历史记录保留。` }) }
watch(packageMode, () => { success.value = ''; error.value = '' })
async function confirmRowAction() { await run(async () => {
  const action = rowAction.value; if (!action) return
  const grant = action.grant, path = `/grants/${encodeURIComponent(grant.id)}`
  if (action.type === 'delete') await request(path, { expectedVersion: grant.version }, 'DELETE')
  else { const patch = { expectedVersion: grant.version, status: action.type === 'enable' ? 'enabled' : 'suspended' }; const preview = await request<ChangePreview>(path+'/preview', patch); await request(path, { ...patch, previewDigest: preview.previewDigest }, 'PATCH') }
  await load(); rowAction.value = null; success.value = action.type === 'delete' ? `“${grant.name}”已删除，授权已撤销，经营数据保留。` : `“${grant.name}”已${action.type === 'enable' ? '启用' : '停用'}，在线实例通常60秒内同步。`
}) }
</script>

<template>
  <CenterLayout :authenticated="!!token" :page="page" :busy="busy" :username="profile?.displayName || login.username" :can-manage-accounts="profile?.canManageAccounts" @navigate="page=$event" @refresh="run(load)" @logout="signOut">
    <form v-if="!token" class="login-card login" @submit.prevent="signIn">
      <div class="login-card-heading"><span class="brand-mark brand-text-mark">羽</span><div><strong>羽枢 YushuHub</strong><span>独立授权中心</span></div></div>
      <div class="login-title"><h2>欢迎回来</h2><p>使用运营账号登录授权中心</p></div>
      <label for="operator-name">账号</label><div class="field-control"><UserRound :size="18" /><input id="operator-name" v-model="login.username" autocomplete="username" placeholder="请输入运营账号" required /></div>
      <label for="operator-password">密码</label><div class="field-control"><LockKeyhole :size="18" /><input id="operator-password" v-model="login.password" type="password" autocomplete="current-password" placeholder="请输入密码" required /></div>
      <label v-if="loginMode==='totp'" for="operator-totp">动态验证码</label><div v-if="loginMode==='totp'" class="field-control"><ShieldCheck :size="18" /><input id="operator-totp" v-model="login.code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" required /></div>
      <template v-else><label for="operator-captcha">图片验证码</label><div class="login-captcha-row"><div class="field-control"><ShieldCheck :size="18" /><input id="operator-captcha" v-model="login.captchaAnswer" maxlength="5" autocomplete="off" placeholder="输入图中字符" required /></div><button class="login-captcha-image" type="button" :disabled="busy" aria-label="刷新验证码" title="看不清？点击刷新" @click="run(refreshLoginChallenge)"><img v-if="captchaImage" :src="captchaImage" alt="登录图片验证码" /><span v-else>加载验证码</span></button></div></template>
      <p v-if="error" class="error" role="alert">{{ error }}</p><p v-if="success" class="success" role="status">{{ success }}</p><button class="primary primary-button login-button" :disabled="busy || !loginMode"><span>{{ busy ? '正在登录…' : '登录授权中心' }}</span><ArrowRight :size="18" /></button><p class="security-note">登录凭据仅用于本次会话</p>
    </form>
    <template v-else>
      <div class="page-heading"><div><span class="eyebrow">{{ page === 'grants' ? 'LICENSE MANAGEMENT' : page === 'packages' ? 'PACKAGE CONFIGURATION' : page === 'accounts' ? 'ADMIN ACCOUNTS' : page === 'password' ? 'ACCOUNT SECURITY' : 'OPERATION AUDIT' }}</span><h1>{{ page === 'grants' ? '授权管理' : page === 'packages' ? '套餐配置' : page === 'accounts' ? '账号管理' : page === 'password' ? '修改密码' : '操作审计' }}</h1><p>{{ page === 'grants' ? '管理个人版和企业版授权、套餐与部署绑定。' : page === 'packages' ? '按经营需要组合功能和额度，直接编辑保存，关联授权同步生效。' : page === 'accounts' ? '管理授权中心的管理员账号和登录密码。' : page === 'password' ? '维护自己的账号密码与登录安全。' : '追踪授权变更，检查到期通知的发送结果。' }}</p></div><button v-if="page==='grants'" class="primary" :disabled="busy || !(state.packages.length || state.enterprise?.packages.length)" @click="error=''; showIssue=true"><Plus :size="17" />签发授权</button></div>
      <p v-if="error" class="error" role="alert">{{ error }}</p><p v-if="success" class="success" role="status">{{ success }}</p>
      <section v-if="secretResult" class="card notice"><div class="section-heading"><h2>一次性资料</h2><button @click="secretResult=''">已保存，隐藏</button></div><p>请通过受控方式交付给对应部署的负责人，关闭后不再显示。</p><code>{{ secretResult }}</code></section>
      <template v-if="page==='grants'">
        <div class="stats"><article class="metric-card"><span>全部授权</span><strong>{{ counts.total }}</strong><small>含个人版与企业版</small><span class="metric-icon"><KeyRound :size="20" /></span></article><article class="metric-card"><span>正常状态</span><strong>{{ counts.enabled }}</strong><small>当前有效且未暂停的授权</small><span class="metric-icon"><ShieldCheck :size="20" /></span></article><article class="metric-card"><span>企业版</span><strong>{{ counts.enterprise }}</strong><small>独立部署的企业授权</small><span class="metric-icon"><SlidersHorizontal :size="20" /></span></article></div>
        <section class="list-toolbar" aria-label="授权筛选"><div class="search-field"><Search :size="17" /><input v-model="search" aria-label="搜索代理" placeholder="搜索名称、域名或授权编号" /></div><select v-if="state.enterprise" v-model="modeFilter" aria-label="筛选授权模式"><option value="all">全部模式</option><option value="enterprise">企业版</option><option value="fixed">固定 OKPA</option><option value="custom">自定义服务商</option></select><select v-model="statusFilter" aria-label="筛选授权状态"><option value="all">全部状态</option><option value="enabled">正常</option><option value="suspended">暂停</option><option value="expired">已到期</option><option value="revoked">已撤销</option></select><button @click="search='';statusFilter='all';modeFilter='all'"><RotateCcw :size="15" />重置</button><span class="result-count">共 {{ visibleGrants.length }} 条</span></section>
        <section class="card list-card"><div class="table-scroll"><table><thead><tr><th>授权主体</th><th>模式 / 套餐</th><th>状态 / 期限</th><th>部署绑定</th><th class="action-column">操作</th></tr></thead><tbody><tr v-for="g in visibleGrants" :key="g.id"><td><div class="entity-cell"><span class="entity-icon"><KeyRound :size="18" /></span><div><strong>{{ g.name }}</strong><small>{{ g.id }}</small></div></div></td><td>{{ modeLabel(g.modelMode) }}<small>{{ packageLabel(catalog(g.modelMode).packages,g.packageId,g.packageVersion) }}</small><small v-if="g.modelMode === 'enterprise' && g.usage">构建 {{ g.usage.builds }} / {{ quotaLabel(g.quotas.builds) }}</small><small v-if="g.modelMode === 'enterprise'">每家企业员工上限 {{ g.quotas.seats?.value ?? '未设置' }}</small></td><td><span class="status-badge" :class="g.status === 'enabled' && g.expiresAt && Date.parse(g.expiresAt) <= Date.now() ? 'expired' : g.status">{{ statusLabel(g.status === 'enabled' && g.expiresAt && Date.parse(g.expiresAt) <= Date.now() ? 'expired' : g.status) }}</span><small>{{ g.expiresAt ? new Date(g.expiresAt).toLocaleString('zh-CN') : '不限期' }}</small></td><td class="binding-cell">{{ g.domain }}<small>{{ g.offline ? '完全离线 · ' : '' }}{{ g.instanceId || '未激活' }}</small><label v-if="g.offline && g.status==='enabled' && g.expiresAt" style="cursor:pointer;color:#235add">导入申请并签发离线授权<input hidden type="file" accept=".yreq" @change="offline(g,$event)"></label></td><td><div class="row-actions"><button class="text-button" :disabled="busy || g.status==='revoked'" @click="edit(g)">管理</button><button v-if="g.status!=='revoked'" class="text-button" :disabled="busy" @click="rowAction={grant:g,type:g.status==='suspended'?'enable':'suspend'}">{{ g.status==='suspended' ? '启用' : '停用' }}</button><button class="text-button danger" :disabled="busy" @click="rowAction={grant:g,type:'delete'}">删除</button><button v-if="!g.offline && !g.instanceId && g.status==='enabled'" class="text-button" :disabled="busy" @click="run(() => deliver(g))">复制接入信息</button></div></td></tr><tr v-if="!visibleGrants.length"><td colspan="5" class="empty-state"><KeyRound :size="28" /><strong>{{ state.grants.length ? '没有符合条件的授权' : state.enterprise ? '尚未签发授权' : '尚未签发代理授权' }}</strong><span>{{ state.grants.length ? '请调整搜索关键词或状态筛选。' : '点击右上方“签发授权”创建第一份授权。' }}</span></td></tr></tbody></table></div></section>
      </template>
      <AccountSettings v-if="profile && (page==='password' || page==='accounts' && profile.canManageAccounts)" :key="page" :mode="page" :profile="profile" :request="request" @password-changed="passwordChanged" />
      <template v-if="page==='packages'">
        <div v-if="state.enterprise" class="product-switch" role="group" aria-label="套餐版本">
          <button v-for="mode in (['personal', 'enterprise'] as const)" :key="mode" :disabled="busy" :aria-pressed="packageMode === mode" @click="packageMode=mode">{{ mode==='enterprise' ? '企业版套餐' : '个人版套餐' }}</button>
        </div>
        <PackageEditor :key="packageMode" :enterprise="packageMode==='enterprise'" :packages="catalog(packageMode).packages" :groups="catalog(packageMode).capabilityGroups" :busy="busy" :message="success" :error-message="error" @save="savePackage" @remove="removePackage" />
      </template>
      <template v-if="page==='audit'"><section class="card"><div class="section-heading"><h2>到期通知</h2><span class="muted">{{ state.notices.length }} 条记录</span></div><p v-if="!state.notices.length" class="empty-note">尚无到期提醒，授权临近到期时会在此显示。</p><div v-for="n in state.notices" :key="n.id" class="notice-row"><span>{{ n.grantName || '历史代理' }}<small>到期前 {{ n.days }} 天</small></span><span class="status-badge" :class="n.deliveredAt ? 'enabled' : 'suspended'">{{ n.cancelledAt ? '已取消' : n.deliveredAt ? '已发送' : n.lastError ? '发送失败，等待重试' : '等待通知发送' }}</span></div></section><section class="card list-card"><div class="section-heading list-heading"><h2>最近操作</h2><span class="muted">{{ state.audit.length }} 条记录</span></div><div class="table-scroll"><table><thead><tr><th>时间</th><th>操作者</th><th>操作</th><th>对象 / 说明</th></tr></thead><tbody><tr v-for="a in state.audit" :key="a.id"><td>{{ new Date(a.at).toLocaleString('zh-CN') }}</td><td>{{ a.actorLabel }}</td><td>{{ a.eventLabel }}</td><td><strong>{{ a.targetLabel }}</strong><small>{{ a.description }}</small></td></tr><tr v-if="!state.audit.length"><td colspan="4" class="empty-note">暂无操作记录</td></tr></tbody></table></div></section></template>
      <dialog v-if="rowAction" ref="actionDialog" class="grant-dialog package-delete-dialog" aria-labelledby="grant-action-title" @cancel.prevent="!busy && (rowAction=null)"><div class="section-heading"><h2 id="grant-action-title">{{ rowAction.type==='delete' ? '删除授权' : rowAction.type==='enable' ? '启用授权' : '停用授权' }}</h2><button :disabled="busy" @click="rowAction=null">关闭</button></div><p>{{ rowAction.grant.name }} · {{ modeLabel(rowAction.grant.modelMode) }}</p><p v-if="rowAction.type==='delete'">删除后授权立即撤销，旧凭据失效。原后台可用同版本、同域名的新授权接续。业务数据与审计记录保留。</p><p v-else-if="rowAction.type==='suspend'">停用后将阻止新的经营请求，在线实例通常60秒内同步。已有数据和累计用量保留，可随时重新启用。</p><p v-else>启用后恢复正常授权状态；仍需满足原有到期时间和部署绑定要求，已到期授权需先续期。</p><p v-if="error" class="error" role="alert">{{ error }}</p><div class="dialog-actions"><button :disabled="busy" @click="rowAction=null">取消</button><button class="primary" :class="{'danger-button':rowAction.type==='delete'}" :disabled="busy" @click="confirmRowAction">{{ rowAction.type==='delete' ? '确认删除授权' : rowAction.type==='enable' ? '确认启用' : '确认停用' }}</button></div></dialog>
      <GrantIssuer v-if="showIssue" :packages="state.packages" :enterprise-packages="state.enterprise?.packages" :initial-mode="modeFilter" :busy="busy" :error="error" @close="showIssue=false" @issue="createGrant" />
      <dialog v-if="selected" ref="managementDialog" class="grant-dialog" aria-labelledby="grant-dialog-title" @cancel.prevent="closeManagement">
        <div class="section-heading"><h2 id="grant-dialog-title">管理授权：{{ selected.name }}</h2><button :disabled="busy" @click="closeManagement">关闭</button></div>
        <p v-if="selected.modelMode==='enterprise'">企业版授权不可转换为个人版。续期和更换套餐都保留累计构建次数。</p><p v-else>修改只影响当前代理。服务商模式与套餐可分别设置，已有用户权益和累计用量保持。</p>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <form @submit.prevent="previewChange"><fieldset class="grid package-controls" :disabled="busy">
          <label>授权状态<select v-model="change.status"><option value="enabled">正常</option><option value="suspended">暂停</option><option value="revoked">撤销（不可恢复）</option></select></label>
          <label v-if="selected.modelMode==='enterprise'">授权模式<input value="企业版" readonly /></label><label v-else>文本服务商模式<select v-model="change.modelMode"><option value="fixed">固定 OKPA API</option><option value="custom">允许自定义服务商</option></select></label>
          <label>功能套餐<select v-model="change.packageKey"><option v-for="p in catalog(selected.modelMode).packages" :key="p.id+':'+p.version" :value="p.id+':'+p.version">{{ p.name }}</option></select></label>
          <label class="checkbox-line"><input v-model="change.neverExpires" type="checkbox" />改为不限期</label>
          <label>新到期时间（留空保持）<input v-model="change.expiresAt" type="datetime-local" :disabled="change.neverExpires" /></label>
          <button :disabled="busy">预览变更</button>
        </fieldset></form>
        <GrantChangePreview v-if="impact" :preview="impact" :packages="catalog(selected.modelMode).packages" :groups="catalog(selected.modelMode).capabilityGroups" />
        <p v-else class="muted">修改配置后，先点击“预览变更”核对，再确认保存。</p>
        <div class="grant-save"><p>确认保存后，在线管理后台通常在60秒内同步新授权。</p><button class="primary" :disabled="busy || !impact" @click="applyChange">确认保存授权变更</button></div>
        <details class="migration-settings"><summary>部署迁移（高级操作）</summary><form class="grid" @submit.prevent="rotate"><label>新实例ID<input v-model="migration.instanceId" required /></label><label>新域名<input v-model="migration.domain" type="url" required /></label><label>双实例小时（0–24）<input v-model.number="migration.overlapHours" type="number" min="0" max="24" /></label><button :disabled="busy">轮换实例凭据</button></form><button :disabled="busy" @click="completeMigration">提前撤销旧实例访问</button></details>
      </dialog>
    </template>
    <OnboardingDelivery v-if="delivery" :delivery="delivery" @close="delivery = null" />
  </CenterLayout>
</template>
