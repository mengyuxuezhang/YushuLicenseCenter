import { composeCenter, enterpriseState, enterpriseView, assertAvailable, checkEnterprisePackage } from './enterprise.mjs'
import { recoverAuthorization } from './recovery.mjs'
import { createOnboardingDelivery } from './onboarding-delivery.mjs'
import crypto from 'node:crypto'
import { createPackage, updatePackage, deletePackage, latestPackage, currentPackages } from './package-management.mjs'
import { presentAudit } from './audit-presentation.mjs'
import { parseSupplierExpiresAt } from './expiry.mjs'
import { CAPABILITY_GROUPS, DEFAULT_PACKAGES } from './packages.mjs'
import { HOUR, digest, domain, enterpriseOrigin, equal, failure, identifier, secret, signClaims, verifyClaims } from './protocol.mjs'

export const emptyCenterState = () => ({ packages: Object.fromEntries(DEFAULT_PACKAGES.map(p => [`${p.id}:${p.version}`, p])), grants: {}, codes: {}, credentials: {}, audit: [], resources: {}, notices: {}, sessions: {}, otpCounters: {} })
const publicGrant = ({ credentialHash, previousBinding, ...grant }) => ({ ...grant, ...(previousBinding ? { previousBinding: { instanceId: previousBinding.instanceId, domain: previousBinding.domain, expiresAt: previousBinding.expiresAt } } : {}) })
function expiry(value) {
  if (value === null) return null
  if (typeof value !== 'string' || !value) throw failure('INVALID_EXPIRY', '期限须为带时区的时间或null')
  try { return parseSupplierExpiresAt(value) } catch { throw failure('INVALID_EXPIRY', '期限须为有效的带时区时间') }
}

function single(input) {
  if (input.parentId || input.parentOrganizationId || input.level !== undefined && input.level !== 1 || input.agentLevel !== undefined && input.agentLevel !== 1) throw failure('SINGLE_AGENT_ONLY', '不支持二级代理或上下级关系')
}
function mode(value, enterprise) {
  if (!(enterprise ? value === 'enterprise' : ['fixed', 'custom'].includes(value)))
    throw failure('INVALID_MODEL_MODE', '企业授权与个人版授权不能互换')
  return value
}
function current(state, id, now) {
  const grant = state.grants[identifier(id)]
  if (!grant || (grant.modelMode === 'enterprise') !== !!state.enterpriseMode || grant.status !== 'enabled' || grant.expiresAt && Date.parse(grant.expiresAt) <= now) throw failure('LICENSE_INACTIVE', '授权不存在、停用、到期或撤销', 403)
  return grant
}
function audit(state, actor, event, id, at, detail = {}) { state.audit.push({ id: crypto.randomUUID(), actor, event, target: id, at, detail, ...(state.enterpriseMode ? { product: 'enterprise' } : {}) }) }
const binding = (grant, instance, now) => grant.instanceId === instance || grant.previousBinding?.instanceId === instance && grant.previousBinding.expiresAt > now
const usage = (state, grant, kind) => Number(grant.initialUsage?.[kind] || 0) + Object.values(state.resources).filter(r => r.grantId === grant.id && r.kind === kind).length

export function createLicenseCenter(options) {
  return composeCenter(options, createPartition)
}

function createPartition({ store, privateKey, publicKeys, keyId, credentialKey, responseProofKeys = {}, centerUrl = 'https://license.okpa.cn', now = Date.now }, enterprise) {
  const address = enterprise ? enterpriseOrigin : domain
  const buildAudience = enterprise ? 'enterprise-build' : 'official-build'
  const audiences = enterprise ? [buildAudience] : [buildAudience, 'official-resources', 'official-updates']
  if (!privateKey || !publicKeys?.[keyId] || !credentialKey) throw new Error('Explicit signing and credential keys required')
  const signing = { privateKey, keyId }, derive = (hash, instance) => crypto.createHmac('sha256', credentialKey).update((enterprise ? 'enterprise:' : '') + `${hash}:${instance}`).digest('base64url')
  function authenticate(state, token) {
    const id = state.credentials[digest(token || '')], grant = id && current(state, id, now())
    if (!grant || !equal(grant.credentialHash, digest(token)) && !(grant.previousBinding?.expiresAt > now() && equal(grant.previousBinding.credentialHash, digest(token)))) throw failure('INSTANCE_UNAUTHORIZED', '实例凭据无效', 401)
    return equal(grant.credentialHash, digest(token)) ? grant : { ...grant, instanceId: grant.previousBinding.instanceId, domain: grant.previousBinding.domain, bindingExpiresAt: grant.previousBinding.expiresAt }
  }
  function certificate(grant) {
    const issuedAt = now()
    return signClaims({ ...publicGrant(grant), aud: enterprise ? 'enterprise-deployment' : 'deployment', hierarchy: 'single', level: 1, agentLevel: 1,
      organizationId: grant.id, authorizationVersion: grant.version, deploymentMode: 'local', iat: issuedAt,
      exp: Math.min(issuedAt + 24 * HOUR, grant.expiresAt ? Date.parse(grant.expiresAt) : Infinity, grant.bindingExpiresAt || Infinity) }, signing)
  }
  function change(state, id, patch) {
    single(patch)
    const original = state.grants[identifier(id)]
    if (!original || original.status === 'revoked') throw failure('LICENSE_REVOKED', '授权不存在或已撤销', 409)
    if (patch.expectedVersion !== original.version) throw failure('VERSION_CONFLICT', '授权已变化，请刷新', 409)
    const grant = structuredClone(original)
    if (patch.status !== undefined) { if (!['enabled', 'suspended', 'revoked'].includes(patch.status)) throw failure('INVALID_STATUS', '状态无效'); grant.status = patch.status }
    if (patch.expiresAt !== undefined) grant.expiresAt = expiry(patch.expiresAt)
    if (patch.modelMode !== undefined) grant.modelMode = mode(patch.modelMode, enterprise)
    if (patch.packageId !== undefined) {
      const pkg = latestPackage(state, identifier(patch.packageId))
      if (!pkg) throw failure('INVALID_PACKAGE', '套餐不存在或已删除')
      if (patch.packageVersion !== undefined && patch.packageVersion !== pkg.version) throw failure('PACKAGE_CHANGED', '套餐已变化，请刷新后重试', 409)
      Object.assign(grant, { packageId: pkg.id, packageVersion: pkg.version, capabilities: structuredClone(pkg.capabilities), quotas: structuredClone(pkg.quotas) })
    }
    assertAvailable(state, grant, now())
    grant.version++
    if (grant.offline && !grant.expiresAt) throw failure('INVALID_MODE','离线授权需要到期时间')
    const impact = { before: publicGrant(original), after: publicGrant(grant), usage: Object.fromEntries(['projects', 'builds'].map(k => [k, usage(state, grant, k)])), preservesUsage: true }
    return { grant, impact: { ...impact, previewDigest: digest(JSON.stringify(impact)) } }
  }
  function validateService(state, token, audience) {
    if (!audiences.includes(audience)) throw failure('INVALID_AUDIENCE', '不支持的官方服务用途', 403)
    const claims = verifyClaims(token, { keys: publicKeys, audience, now: now() }), grant = current(state, claims.sub, now())
    if (!Number.isFinite(grant.activatedAt) || claims.version !== grant.version || claims.rootId !== grant.id || !binding(grant, claims.instanceId, now())) throw failure('STALE_LICENSE', '授权版本或实例已变更', 403)
    if (enterprise) {
      const active = claims.instanceId === grant.instanceId && claims.domain === grant.domain
      const old = grant.previousBinding
      if (claims.modelMode !== 'enterprise' || claims.rootVersion !== grant.version ||
        !(active || old?.expiresAt > now() && claims.instanceId === old.instanceId && claims.domain === old.domain))
        throw failure('STALE_LICENSE', '企业授权或部署绑定已变更', 403)
      const bound = active ? grant : { ...grant, instanceId: old.instanceId, domain: old.domain, bindingExpiresAt: old.expiresAt }
      return { ...claims, grant: publicGrant(bound), root: publicGrant(bound) }
    }
    return { ...claims, grant: publicGrant(grant), root: publicGrant(grant) }
  }
  const delivery = createOnboardingDelivery({ store, signing, publicKeys, centerUrl, now, audit })
  return {
    offline(id, request, actor) {
      if (!enterprise) throw failure('INVALID_MODE','仅企业版支持离线授权')
      return store.transaction(state => {
        const grant = current(state, id, now())
        const {domain: origin, publicKey, challenge, proof} = request ?? {}
        const invalid = () => failure('INVALID_REQUEST','离线申请与授权、实例或有效期不匹配')
        if (!grant.offline || !grant.expiresAt || grant.domain !== origin || request.format !== 'yushu-request-v1' ||
            !/^[A-Za-z0-9_-]{43}$/.test(challenge) || !/^[A-Za-z0-9_-]{59}$/.test(publicKey)) throw invalid()
        const data = Buffer.from(JSON.stringify(['yushu-request-v1',origin,publicKey,challenge]))
        try {
          const key = crypto.createPublicKey({key:Buffer.from(publicKey,'base64url'),format:'der',type:'spki'})
          if (key.asymmetricKeyType !== 'ed25519' || !crypto.verify(null,data,key,Buffer.from(proof,'base64url'))) throw invalid()
        } catch { throw invalid() }
        const instanceId = digest(publicKey).slice(0,32)
        if (Number.isFinite(grant.activatedAt) && (!grant.offline || grant.instanceId !== instanceId)) throw invalid()
        if (grant.offlineChallenge === challenge) throw failure('DUPLICATE','请重新生成申请文件')
        Object.assign(grant,{offline:true,offlineChallenge:challenge,instanceId,activatedAt:grant.activatedAt ?? now(),version:grant.version+1})
        assertAvailable(state,grant,now())
        for (const code of Object.values(state.codes)) if (code.grantId===id) code.status='revoked'
        const certificate = signClaims({aud:'enterprise-offline',modelMode:'enterprise',id,instanceId,publicKey,challenge,
          domain:origin,version:grant.version,quotas:grant.quotas,capabilities:grant.capabilities,
          hierarchy:'single',level:1,status:'enabled',iat:now(),expiresAt:grant.expiresAt,exp:Date.parse(grant.expiresAt)},signing)
        audit(state,actor,'offline_issued',id,now(),{instanceId,version:grant.version})
        return {certificate}
      })
    },
    onboardingInfo: delivery.issue,
    onboardingKeys: delivery.publicKeys,
    async desktopPolicy(input) {
      const origin = address(input.origin), nonce = String(input.nonce || '')
      if (!/^[A-Za-z0-9_-]{43}$/.test(nonce)) throw failure('INVALID_CHALLENGE', '客户端校验挑战无效')
      const state = await store.read(), issuedAt = now()
      const matches = Object.values(state.grants).flatMap(grant => {
        if (grant.offline || (grant.modelMode === 'enterprise') !== enterprise || grant.level !== 1 || grant.deletedAt || grant.status !== 'enabled' || !Number.isFinite(grant.activatedAt) || grant.expiresAt && Date.parse(grant.expiresAt) <= now()) return []
        if (grant.domain === origin) return [grant]
        if (grant.previousBinding?.domain === origin && grant.previousBinding.expiresAt > now()) return [{ ...grant, ...grant.previousBinding, bindingExpiresAt: grant.previousBinding.expiresAt }]
        return []
      })
      if (matches.length !== 1) throw failure('LICENSE_INACTIVE', '部署域名未授权、授权已失效或绑定不唯一', 403)
      const bound = matches[0], grant = state.grants[bound.id]
      return { policy: signClaims({ aud: enterprise ? 'enterprise-desktop' : 'official-desktop', sub: grant.id, instanceId: bound.instanceId, origin, nonce,
        version: grant.version, modelMode: grant.modelMode, ...(enterprise ? {} : { responseProofKeys }), iat: issuedAt,
        exp: Math.min(issuedAt + 24 * HOUR, grant.expiresAt ? Date.parse(grant.expiresAt) : Infinity, bound.bindingExpiresAt || Infinity) }, signing) }
    },
    async list() {
      const state = await store.read(), business = enterpriseView(state)
      const grants = part => Object.values(part.grants).filter(g => !g.deletedAt).map(g => ({
        ...publicGrant(g), usage: Object.fromEntries(['projects', 'builds'].map(k => [k, usage(part, g, k)]))
      }))
      return {
        capabilityGroups: CAPABILITY_GROUPS, packages: currentPackages(state), enterprise: enterpriseState(state),
        grants: [...grants(state), ...grants(business)],
        audit: state.audit.slice(-200).reverse().map(row => presentAudit(row, row.product === 'enterprise' ? business : state)),
        notices: Object.values(state.notices).slice(-200).reverse().map(n => ({
          ...n, grantName: state.grants[n.grantId]?.name || business.grants[n.grantId]?.name || '历史授权'
        }))
      }
    },
    async publishPackage(input, actor) { if (enterprise) checkEnterprisePackage(input); return store.transaction(state => createPackage(state, input, actor, now, audit)) },
    async updatePackage(id, input, actor) { if (enterprise) checkEnterprisePackage(input); return store.transaction(state => updatePackage(state, id, input, actor, now, audit)) },
    deletePackage(id, input, actor) { return store.transaction(state => deletePackage(state, id, input, actor, now, audit)) },
    async issue(input, actor) { single(input); return store.transaction(state => {
      const pkg = latestPackage(state, identifier(input.packageId)), id = identifier(input.id || crypto.randomUUID())
      if (pkg && input.packageVersion !== undefined && input.packageVersion !== pkg.version) throw failure('PACKAGE_CHANGED', '套餐已变化，请刷新后重试', 409)
      if (!pkg || id.length > 64 || Object.keys({ ...state.grants, ...(state.otherGrants ?? state.enterprise?.grants) }).some(key => key.toLowerCase() === id.toLowerCase())) throw failure('INVALID_GRANT', '套餐不存在或授权ID重复', 409)
      const expiresAt = expiry(input.expiresAt), name = String(input.name || '').trim()
      if (!name || name.length > 120 || expiresAt && Date.parse(expiresAt) <= now()) throw failure('INVALID_GRANT', '名称或期限无效')
      const initialUsage = Object.fromEntries(['projects', 'builds'].map(kind => { const value = input.initialUsage?.[kind] ?? 0; if (!Number.isSafeInteger(value) || value < 0) throw failure('INVALID_USAGE', '期初已用额度必须为非负整数'); return [kind, value] }))
      const imported = Object.fromEntries(['projects', 'builds'].map(kind => {
        const ids = input.initialResourceIds?.[kind] || []
        if (!Array.isArray(ids) || ids.length > 2000 || new Set(ids).size !== ids.length || ids.length > initialUsage[kind]) throw failure('INVALID_USAGE', '期初资源清单必须唯一且不能超过已用数量')
        return [kind, ids.map(value => identifier(value))]
      }))
      const importedUsage = structuredClone(initialUsage)
      for (const kind of ['projects', 'builds']) initialUsage[kind] -= imported[kind].length
      const grant = { id, name, level: 1, modelMode: mode(input.modelMode, enterprise), packageId: pkg.id, packageVersion: pkg.version, capabilities: structuredClone(pkg.capabilities), quotas: structuredClone(pkg.quotas), initialUsage, importedUsage,
        version: 1, status: 'enabled', expiresAt, domain: address(input.domain), instanceId: null, activatedAt: null, createdAt: now() }
      if (input.offline === true) {
        if (!enterprise || !expiresAt || !Number.isSafeInteger(pkg.quotas.seats?.value)) throw failure('INVALID_MODE','离线企业须设置到期时间和员工上限')
        grant.offline = true
      }
      state.grants[id] = grant
      for (const kind of ['projects', 'builds']) for (const resourceId of imported[kind]) state.resources[JSON.stringify([id, kind, resourceId])] = { grantId: id, rootId: id, organizationId: id, kind, resourceId, reservationId: crypto.randomUUID(), provisional: false, confirmed: true, imported: true, createdAt: now() }
      const code = grant.offline ? null : secret()
      if (code) state.codes[digest(code)] = { grantId: id, status: 'unused', expiresAt: now() + 7 * 24 * HOUR }
      audit(state, actor, 'grant_issued', id, now(), { initialUsage }); return { grant: publicGrant(grant), code }
    }) },
    preview: async (id, patch) => change(await store.read(), id, patch).impact,
    update(id, patch, actor) { return store.transaction(state => { const { grant, impact } = change(state, id, patch); if (patch.previewDigest !== impact.previewDigest) throw failure('PREVIEW_CHANGED', '需先预览当前变更影响', 409); state.grants[id] = grant; audit(state, actor, 'grant_updated', id, now(), { version: grant.version, beforeStatus: impact.before.status, afterStatus: grant.status }); return publicGrant(grant) }) },
    deleteGrant(id, input, actor) { return store.transaction(state => {
      const grant = state.grants[identifier(id)]
      if (!grant || grant.deletedAt) throw failure('GRANT_NOT_FOUND', '授权不存在或已删除', 404)
      if (grant.version !== input.expectedVersion) throw failure('VERSION_CONFLICT', '授权已变化，请刷新后重试', 409)
      Object.assign(grant, { status: 'revoked', deletedAt: now(), version: grant.version + 1 })
      for (const code of Object.values(state.codes)) if (code.grantId === id && code.status === 'unused') code.status = 'revoked'
      for (const notice of Object.values(state.notices)) if (notice.grantId === id && !notice.deliveredAt) notice.cancelledAt = now()
      for (const [hash, grantId] of Object.entries(state.credentials)) if (grantId === id) delete state.credentials[hash]
      audit(state, actor, 'grant_deleted', id, now(), { name: grant.name }); return { deleted: true }
    }) },
    reissueCode(id, actor) { return store.transaction(state => { const grant = current(state, id, now()); if (grant.offline || Number.isFinite(grant.activatedAt)) throw failure('ALREADY_ACTIVATED', '已激活实例通过换机或续期处理', 409); for (const c of Object.values(state.codes)) if (c.grantId === id && c.status === 'unused') c.status = 'revoked'; const code = secret(); state.codes[digest(code)] = { grantId: id, status: 'unused', expiresAt: now() + 7 * 24 * HOUR }; audit(state, actor, 'code_reissued', id, now()); return { code } }) },
    activate(input) { single(input); const instanceId = identifier(input.instanceId), origin = address(input.domain), requestId = identifier(input.requestId); return store.transaction(state => {
      const hash = digest(input.code || ''), code = state.codes[hash]
      if (!code || !['unused', 'used'].includes(code.status) || code.status === 'unused' && code.expiresAt <= now()) throw failure('INVALID_CODE', '激活码不存在、过期或作废', 403)
      const grant = current(state, code.grantId, now())
      if (grant.offline) throw failure('INVALID_MODE','请导入离线授权文件')
      if (enterprise && input.modelMode !== undefined) mode(input.modelMode, true)
      if (code.expectedInstanceId && code.expectedInstanceId !== instanceId) throw failure('BINDING_MISMATCH', '接入信息与实例不符', 403)
      if (grant.domain !== origin || code.status === 'used' && (code.requestId !== requestId || grant.instanceId !== instanceId)
        || code.status === 'unused' && Number.isFinite(grant.activatedAt)) throw failure('BINDING_MISMATCH', '激活码或部署绑定不匹配', 403)
      if (code.status === 'unused' && input.previousBinding) { const sourceId = recoverAuthorization(state, grant, input.previousBinding, now()); audit(state, grant.id, 'grant_recovered', grant.id, now(), { previousLicenseId: sourceId }) }
      const credential = derive(hash, instanceId)
      if (code.status === 'unused') { code.status = 'used'; code.requestId = requestId; code.usedAt = now(); Object.assign(grant, { instanceId, activatedAt: now(), credentialHash: digest(credential) }); state.credentials[grant.credentialHash] = grant.id; audit(state, grant.id, 'activated', grant.id, now()) }
      assertAvailable(state, grant, now())
      if (!equal(grant.credentialHash, digest(credential))) throw failure('BINDING_MISMATCH', '凭据已轮换', 403)
      return { id: grant.id, credential, certificate: certificate(grant) }
    }) },
    async refresh(token) { const grant = authenticate(await store.read(), token); return { grants: [{ id: grant.id, version: grant.version, certificate: certificate(grant) }] } },
    async serviceToken(token, audience) {
      if (!audiences.includes(audience)) throw failure('INVALID_AUDIENCE', '不支持的服务用途')
      const grant = authenticate(await store.read(), token), issuedAt = now()
      return { token: signClaims({
        aud: audience, sub: grant.id, rootId: grant.id, version: grant.version, rootVersion: grant.version,
        ...(enterprise ? { domain: grant.domain, modelMode: grant.modelMode } : {}),
        instanceId: grant.instanceId, capabilities: grant.capabilities, iat: issuedAt,
        exp: Math.min(issuedAt + 60_000, grant.expiresAt ? Date.parse(grant.expiresAt) : Infinity, grant.bindingExpiresAt || Infinity)
      }, signing) }
    },
    introspect: async (token, audience) => validateService(await store.read(), token, audience),
    async rotate(id, input, actor) { single(input); const instanceId = identifier(input.instanceId), origin = address(input.domain), overlapHours = input.overlapHours ?? 0; if (!Number.isFinite(overlapHours) || overlapHours < 0 || overlapHours > 24) throw failure('INVALID_OVERLAP', '临时双实例不得超过24小时'); return store.transaction(state => { const grant = current(state, id, now()); if (grant.offline) throw failure('INVALID_MODE','离线实例请使用申请文件'); if (!Number.isFinite(grant.activatedAt) || input.expectedVersion !== grant.version) throw failure('VERSION_CONFLICT', '授权未激活或版本已变化', 409); if (grant.previousBinding) delete state.credentials[grant.previousBinding.credentialHash]; grant.previousBinding = overlapHours ? { credentialHash: grant.credentialHash, instanceId: grant.instanceId, domain: grant.domain, expiresAt: now() + overlapHours * HOUR } : null; if (!overlapHours) delete state.credentials[grant.credentialHash]; const credential = secret(); Object.assign(grant, { credentialHash: digest(credential), instanceId, domain: origin, version: grant.version + 1 }); assertAvailable(state, grant, now()); state.credentials[grant.credentialHash] = id; audit(state, actor, 'instance_rotated', id, now(), { instanceId, overlapHours }); return { credential, certificate: certificate(grant) } }) },
    completeMigration(id, input, actor) { return store.transaction(state => { const grant = current(state, id, now()); if (grant.offline) throw failure('INVALID_MODE','离线授权不允许在线换绑'); if (input.expectedVersion !== grant.version) throw failure('VERSION_CONFLICT', '授权版本已变化', 409); if (grant.previousBinding) delete state.credentials[grant.previousBinding.credentialHash]; grant.previousBinding = null; audit(state, actor, 'migration_completed', id, now()); return publicGrant(grant) }) },
    async resourceUsage(token) { const state = await store.read(), { grant } = validateService(state, token, buildAudience); return Object.fromEntries(['projects', 'builds'].map(k => [k, { used: usage(state, grant, k), quota: grant.quotas[k], limit: grant.quotas[k].mode === 'limited' ? grant.quotas[k].value : 0 }])) },
    resource(token, input) { return store.transaction(state => {
      const { grant } = validateService(state, token, buildAudience), kind = input.kind, resourceId = identifier(input.resourceId), action = input.action || 'reserve'
      if (!['projects', 'builds'].includes(kind)) throw failure('INVALID_QUOTA', '额度类别无效')
      const key = JSON.stringify([grant.id, kind, resourceId]), row = state.resources[key]
      if (action === 'status') return row || null
      if (!grant.capabilities.some(c => c.enabled && c.key === (kind === 'builds' ? 'builds.create' : 'projects.manage'))) throw failure('CAPABILITY_DENIED', '未授权该能力', 403)
      if (action === 'release' || action === 'cancel') { if (kind === 'builds' && (!row?.provisional || row.confirmed)) throw failure('BUILD_QUOTA_IMMUTABLE', '已受理构建次数不可释放', 409); if (row && input.reservationId !== row.reservationId) throw failure('RESOURCE_VERSION_CONFLICT', '预占身份不匹配', 409); delete state.resources[key]; return { released: true } }
      if (action === 'confirm') { if (!row || row.reservationId !== input.reservationId) throw failure('RESOURCE_VERSION_CONFLICT', '预占身份不匹配', 409); row.confirmed = true; return row }
      if (action !== 'reserve') throw failure('INVALID_ACTION', '无效额度操作')
      if (row) return row
      const q = grant.quotas[kind]; if (q.mode === 'none' || q.mode === 'limited' && usage(state, grant, kind) >= q.value) throw failure('QUOTA_EXHAUSTED', '授权额度不足', 403)
      const result = { grantId: grant.id, rootId: grant.id, organizationId: grant.id, kind, resourceId, reservationId: crypto.randomUUID(), provisional: input.provisional === true, confirmed: input.provisional !== true, createdAt: now() }; state.resources[key] = result; audit(state, grant.id, 'resource_reserved', resourceId, now(), { kind }); return result
    }) },
    reminders() { return store.transaction(state => { const result = []; for (const g of Object.values({ ...state.grants, ...state.enterprise?.grants })) if (g.status === 'enabled' && g.expiresAt && Date.parse(g.expiresAt) > now()) { const days = [1, 7, 30].find(d => Date.parse(g.expiresAt) - now() <= d * 24 * HOUR); if (!days) continue; const at = Date.parse(g.expiresAt) - days * 24 * HOUR, key = JSON.stringify([g.id, g.expiresAt, days]); if (at >= g.createdAt && !state.notices[key]) { const row = { id: digest(key), grantId: g.id, days, expiresAt: g.expiresAt, createdAt: now() }; state.notices[key] = row; result.push(row) } } return result }) },
  }
}
