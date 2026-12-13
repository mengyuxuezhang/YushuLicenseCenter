import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import test from 'node:test'
import express from 'express'
import { memoryStateStore } from '../../repositories/authorization-state.mjs'
import { registerLicenseCenterRoutes } from '../../routes/license-center.mjs'
import { createLicenseCenter, emptyCenterState } from './center.mjs'
import { HOUR, secret, verifyClaims, signClaims } from './protocol.mjs'
import { createDeploymentClient, emptyDeploymentState } from './deployment-client.mjs'

const origin = 'https://tenant.example.test'
const actor = 'fixture'
const build = 'enterprise-build'
const base = { domain: origin, instanceId: 'machine-1', requestId: 'first' }
const spec = {
  id: 'tenant',
  name: '测试企业',
  modelMode: 'enterprise',
  packageId: 'enterprise',
  domain: origin,
  expiresAt: null,
}
function fixture() {
  let clock = Date.UTC(2026, 11, 12)
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const store = memoryStateStore(emptyCenterState())
  const keys = { demo: publicKey }
  const options = {
    store,
    privateKey,
    publicKeys: keys,
    keyId: 'demo',
    centerUrl: 'https://auth.example.test',
    credentialKey: randomBytes(48),
    now: () => clock,
  }
  const center = createLicenseCenter(options)
  const enterprise = center.enterprise
  const issue = (input = {}) => center.issue({ ...spec, ...input }, actor)
  const activate = async (input) => enterprise.activate({ ...base, code: (await issue(input)).code })
  const verify = (value, audience, instanceId = base.instanceId) =>
    verifyClaims(value, { audience, keys, instanceId, now: clock })
  const edit = async (id, patch) =>
    center.update(
      id,
      {
        ...patch,
        previewDigest: (await center.preview(id, patch)).previewDigest,
      },
      actor,
    )
  return {
    center,
    enterprise,
    store,
    options,
    issue,
    activate,
    verify,
    edit,
    advance(ms) {
      clock += ms
    },
  }
}

test('企业接入签名与临时激活码受实例约束，旧个人版部署凭据保持兼容', async () => {
  const f = fixture()
  const initial = await f.issue({ expiresAt: new Date(f.options.now() + 30 * 24 * HOUR).toISOString() })
  assert.equal(initial.grant.modelMode, 'enterprise')
  const info = await f.center.onboardingInfo(initial.grant.id, actor)
  const packet = JSON.parse(Buffer.from(info.text.slice('YUSHU1.'.length), 'base64url'))
  assert.equal(f.center.onboardingKeys().enterprise, 1)
  assert.equal(packet.modelMode, 'enterprise')
  const proof = f.verify(packet.proof, 'enterprise-onboarding', packet.instanceId)
  assert.equal(proof.sub, initial.grant.id)
  assert.equal(proof.origin, origin)
  assert.equal(proof.exp - proof.iat, 7 * 24 * HOUR)
  assert.throws(() => f.verify(packet.proof, 'authorization-onboarding', packet.instanceId))
  await assert.rejects(f.enterprise.activate({ ...base, code: initial.code }), { code: 'INVALID_CODE' })
  await assert.rejects(f.enterprise.activate({ ...base, code: packet.activationCode }), {
    code: 'BINDING_MISMATCH',
  })
  const input = { ...base, code: packet.activationCode, instanceId: packet.instanceId }
  await assert.rejects(f.center.activate(input), { code: 'INVALID_CODE' })
  const active = await f.enterprise.activate(input)
  assert.equal((await f.enterprise.activate(input)).credential, active.credential)
  await assert.rejects(f.enterprise.activate({ ...input, requestId: 'changed' }))
  const claims = f.verify(active.certificate, 'enterprise-deployment', input.instanceId)
  assert.equal(claims.exp - claims.iat, 24 * HOUR)
  assert.equal(claims.modelMode, 'enterprise')
  assert.equal(claims.domain, origin)
  assert.throws(() => f.verify(active.certificate + '=', 'enterprise-deployment', input.instanceId))
  assert.throws(() => f.verify(active.certificate, 'deployment', input.instanceId))
  for (const edits of [{ modelMode: 'custom' }, { exp: claims.exp + 1 }, { domain: origin + '/admin' }])
    assert.throws(() =>
      f.verify(signClaims({ ...claims, ...edits }, f.options), 'enterprise-deployment', input.instanceId),
    )
  const root = await f.store.read()
  assert.deepEqual(root.grants, {})
  assert.deepEqual(root.credentials, {})
  assert.ok(!JSON.stringify(root).includes(packet.activationCode))
  assert.ok(!JSON.stringify(await f.center.list()).includes('credentialHash'))
  // 旧版仅操作原有根集合。模拟其读写再交由升级后的中心续签。
  await f.store.transaction((state) => {
    state.sessions.legacy = { expiresAt: 123 }
  })
  const again = createLicenseCenter(f.options)
  assert.equal((await again.enterprise.refresh(active.credential)).grants[0].id, claims.id)
  assert.equal((await f.store.read()).sessions.legacy.expiresAt, 123)
})

test('相同部署域名可同时授权个人版与企业版，凭据、官方服务、桌面策略、复用身份均不串用', async () => {
  for (const modelMode of ['custom', 'fixed']) {
    const f = fixture()
    const other = await f.issue({ id: 'legacy', packageId: 'standard', modelMode })
    await assert.rejects(f.enterprise.activate({ ...base, code: other.code }), { code: 'INVALID_CODE' })
    const p = await f.center.activate({ ...base, code: other.code })
    const e = await f.activate()
    const input = { origin, nonce: secret() }
    const pPolicy = (await f.center.desktopPolicy(input)).policy
    const ePolicy = (await f.enterprise.desktopPolicy(input)).policy
    assert.equal(f.verify(pPolicy, 'official-desktop').modelMode, modelMode)
    const desktop = f.verify(ePolicy, 'enterprise-desktop')
    assert.equal(desktop.modelMode, 'enterprise')
    assert.equal(desktop.nonce, input.nonce)
    assert.equal(desktop.responseProofKeys, undefined)
    assert.throws(() => f.verify(ePolicy, 'official-desktop'))
    assert.throws(() => f.verify(pPolicy, 'enterprise-desktop'))
    await assert.rejects(f.enterprise.refresh(p.credential))
    await assert.rejects(f.center.refresh(e.credential))
    await assert.rejects(f.center.preview('legacy', { expectedVersion: 1, modelMode: 'enterprise' }))
    await assert.rejects(f.center.preview('tenant', { expectedVersion: 1, modelMode }))
    await assert.rejects(f.center.preview('tenant', { expectedVersion: 1, packageId: 'standard' }))
    await assert.rejects(f.issue({ id: 'other', packageId: 'standard' }))
    for (const audience of ['official-build', 'official-resources', 'official-updates']) {
      await assert.rejects(f.center.serviceToken(e.credential, audience))
      await assert.rejects(f.enterprise.serviceToken(e.credential, audience))
      const personal = (await f.center.serviceToken(p.credential, audience)).token
      await assert.rejects(f.enterprise.introspect(personal, build))
      await assert.rejects(f.enterprise.resourceUsage(personal))
      assert.equal((await f.center.introspect(personal, audience)).grant.id, p.id)
    }
    const token = (await f.enterprise.serviceToken(e.credential, build)).token
    await assert.rejects(f.enterprise.serviceToken(p.credential, build))
    await assert.rejects(f.center.introspect(token, 'official-build'))
    await assert.rejects(f.center.resource(token, { kind: 'builds', resourceId: 'build' }))
    const duplicate = await f.issue({ id: 'another' })
    await assert.rejects(f.enterprise.activate({ ...base, code: duplicate.code }), {
      code: 'BINDING_CONFLICT',
    })
    await f.center.deleteGrant(p.id, { expectedVersion: 1 }, actor)
    await assert.rejects(
      f.enterprise.activate({
        ...base,
        code: duplicate.code,
        previousBinding: { ...base, grantId: p.id, credential: p.credential },
      }),
      { code: 'RECOVERY_BINDING_MISMATCH' },
    )
    await assert.rejects(f.center.desktopPolicy(input))
    assert.ok((await f.enterprise.desktopPolicy(input)).policy)
  }
})

test('企业套餐同步、并发预占、释放未确认构建和已确认累计次数不可冲销', async () => {
  const { center, enterprise, activate, verify, advance } = fixture()
  const { credential } = await activate()
  const token = async () => (await enterprise.serviceToken(credential, build)).token
  const old = await token()
  const state = await center.list()
  const pkg = state.enterprise.packages[0]
  assert.deepEqual(
    state.packages.map((p) => p.id),
    ['standard'],
  )
  assert.equal(pkg.grantCount, 1)
  await assert.rejects(enterprise.deletePackage(pkg.id, { expectedVersion: 1 }, actor), {
    code: 'PACKAGE_IN_USE',
  })
  await assert.rejects(enterprise.publishPackage(state.packages[0], actor), { code: 'INVALID_CAPABILITY' })
  await assert.rejects(enterprise.updatePackage(pkg.id, { ...pkg, expectedVersion: 1 }, actor), {
    code: 'INVALID_QUOTA',
  })
  const seats = { mode: 'limited', value: 5 }
  const quotas = { ...pkg.quotas, builds: { mode: 'limited', value: 1 }, seats }
  await assert.rejects(enterprise.updatePackage(pkg.id, {
    ...pkg, expectedVersion: 1, quotas: { ...quotas, seats: { ...seats, value: 100001 } },
  }, actor), { code: 'INVALID_QUOTA' })
  await enterprise.updatePackage(pkg.id, { ...pkg, expectedVersion: 1, quotas }, actor)
  const refreshed = await enterprise.refresh(credential)
  const [deployment] = refreshed.grants
  assert.deepEqual(verify(deployment.certificate, 'enterprise-deployment').quotas.seats, seats)
  assert.equal((await center.list()).packages[0].quotas.seats, undefined)
  await assert.rejects(enterprise.introspect(old, build), { code: 'STALE_LICENSE' })
  const active = await token()
  const claims = verify(active, build)
  assert.equal(claims.exp - claims.iat, 60000)
  assert.equal((await enterprise.introspect(active, build)).grant.modelMode, 'enterprise')
  const reserve = (resourceId) =>
    enterprise.resource(active, { kind: 'builds', resourceId, provisional: true })
  const rows = await Promise.allSettled(['a', 'b'].map(reserve))
  assert.equal(rows.filter((r) => r.status === 'fulfilled').length, 1)
  const row = rows.find((r) => r.status === 'fulfilled').value
  assert.equal((await reserve(row.resourceId)).reservationId, row.reservationId)
  await enterprise.resource(active, { ...row, action: 'cancel' })
  const accepted = await reserve('accepted')
  await enterprise.resource(active, { ...accepted, action: 'confirm' })
  assert.equal((await enterprise.resource(active, { ...accepted, action: 'status' })).confirmed, true)
  await assert.rejects(enterprise.resource(active, { ...accepted, action: 'cancel' }), {
    code: 'BUILD_QUOTA_IMMUTABLE',
  })
  assert.equal((await enterprise.resourceUsage(active)).builds.used, 1)
  advance(60000)
  await assert.rejects(enterprise.introspect(active, build), { code: 'INVALID_LICENSE' })
})

test('企业授权停启、迁移重叠、旧凭据回收、到期与同产品接续保留构建用量', async () => {
  const { center, enterprise, activate, issue, edit, advance, verify, options } = fixture()
  const e = await activate({ initialUsage: { builds: 3 } })
  await edit(e.id, { expectedVersion: 1, status: 'suspended' })
  await assert.rejects(enterprise.refresh(e.credential))
  await edit(e.id, {
    expectedVersion: 2,
    status: 'enabled',
    expiresAt: new Date(options.now() + 2 * HOUR).toISOString(),
  })
  const moved = await center.rotate(
    e.id,
    { expectedVersion: 3, instanceId: 'new', domain: 'https://next.example.test', overlapHours: 1 },
    actor,
  )
  const old = (await enterprise.serviceToken(e.credential, build)).token
  assert.equal((await enterprise.introspect(old, build)).grant.domain, origin)
  const policy = verify(
    (await enterprise.desktopPolicy({ origin, nonce: secret() })).policy,
    'enterprise-desktop',
  )
  assert.equal(policy.exp - policy.iat, HOUR)
  await center.completeMigration(e.id, { expectedVersion: 4 }, actor)
  await assert.rejects(enterprise.refresh(e.credential))
  await assert.rejects(enterprise.introspect(old, build))
  const next = verify(moved.certificate, 'enterprise-deployment', 'new')
  advance(2 * HOUR)
  await assert.rejects(enterprise.refresh(moved.credential))
  const replacement = await issue({ id: 'replacement', domain: next.domain })
  const recovered = await enterprise.activate({
    ...base,
    domain: next.domain,
    code: replacement.code,
    previousBinding: {
      grantId: e.id,
      instanceId: 'new',
      domain: next.domain,
      credential: moved.credential,
    },
  })
  assert.equal(verify(recovered.certificate, 'enterprise-deployment').businessId, e.id)
  const token = (await enterprise.serviceToken(recovered.credential, build)).token
  assert.equal((await enterprise.resourceUsage(token)).builds.used, 3)
  await center.deleteGrant(replacement.grant.id, { expectedVersion: 1 }, actor)
  await assert.rejects(enterprise.refresh(recovered.credential))
  await assert.rejects(enterprise.introspect(token, build))
})

test('真实本地 HTTP 运营员签发及企业接入、构建、桌面校验，个人版参考客户端不接受企业证书', async (t) => {
  const { center, options } = fixture()
  const app = express(),
    operator = secret()
  app.use(express.json())
  registerLicenseCenterRoutes(app, {
    center,
    operators: {
      async authenticate(value) {
        if (value !== operator) throw Object.assign(new Error(), { statusCode: 401 })
        return actor
      },
    },
  })
  app.use((error, req, res, next) =>
    res.status(error.statusCode || 500).json({ success: false, code: error.code }),
  )
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const url = 'http://127.0.0.1:' + server.address().port + '/api/license-center/v1'
  const send = async (path, body, token) => {
    const response = await fetch(url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
    })
    const reply = await response.json()
    assert.equal(response.ok, reply.success)
    return reply
  }
  assert.equal((await send('/operator/grants', spec)).success, false)
  const { grant } = (await send('/operator/grants', spec, operator)).data
  const { text } = (await send('/operator/grants/' + grant.id + '/onboarding', {}, operator)).data
  const packet = JSON.parse(Buffer.from(text.slice(7), 'base64url'))
  const e = '/enterprise'
  const input = { ...base, code: packet.activationCode, instanceId: packet.instanceId }
  assert.equal((await send('/activate', input)).success, false)
  const { credential } = (await send(e + '/activate', input)).data
  const refreshed = await send(e + '/refresh', {}, credential)
  assert.equal(refreshed.data.grants[0].id, grant.id)
  const personal = createDeploymentClient({
    store: memoryStateStore(emptyDeploymentState()),
    centerUrl: options.centerUrl,
    instanceId: packet.instanceId,
    publicUrl: origin,
    publicKeys: options.publicKeys,
    now: options.now,
    fetchImpl: async () => Response.json(refreshed),
  })
  await assert.rejects(personal.adoptCredential(credential), { code: 'INVALID_LICENSE' })
  const { token } = (await send(e + '/service-token', { audience: build }, credential)).data
  assert.equal((await send(e + '/introspect', { audience: build }, token)).data.grant.id, grant.id)
  const item = { kind: 'builds', resourceId: randomUUID(), provisional: true }
  const row = (await send(e + '/resources/reserve', item, token)).data
  assert.equal((await send(e + '/resources/confirm', row, token)).data.confirmed, true)
  assert.equal((await send(e + '/resources/usage', {}, token)).data.builds.used, 1)
  assert.equal((await send('/resources/usage', {}, token)).success, false)
  assert.ok((await send(e + '/desktop-policy', { origin, nonce: secret() })).data.policy)
})
