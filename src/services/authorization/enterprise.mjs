import { failure, identifier } from './protocol.mjs'
import { currentPackages } from './package-management.mjs'

const keys = ['projects.manage', 'builds.create']
const groups = [
  {
    name: '企业桌面构建',
    permissions: [
      { key: keys[0], name: '企业项目', description: '管理本部署的共享构建项目。', planned: false },
      { key: keys[1], name: '企业构建', description: '在企业专用构建服务中提交任务。', planned: false },
    ],
  },
]

function initial() {
  const pkg = {
    id: 'enterprise',
    name: '企业基础套餐',
    version: 1,
    capabilities: keys.map((key) => ({ key, enabled: true, transferable: false, limitValue: 0 })),
    quotas: { projects: { mode: 'limited', value: 1 }, builds: { mode: 'limited', value: 10 } },
  }
  return { grants: {}, packages: { 'enterprise:1': pkg }, credentials: {}, codes: {}, resources: {} }
}

// 旧程序只读取根级个人版集合。企业记录与个人版仍由同一 MySQL 行锁保证事务性。
export function enterpriseView(root, persist = false) {
  const state = root.enterprise ?? initial()
  if (persist) root.enterprise = state
  return {
    ...state,
    operators: root.operators,
    audit: root.audit,
    notices: root.notices,
    otherGrants: root.grants,
    enterpriseMode: true,
  }
}

export function enterpriseState(root) {
  return { packages: currentPackages(enterpriseView(root)), capabilityGroups: groups }
}

export function checkEnterprisePackage(input) {
  if (!Array.isArray(input.capabilities) || input.capabilities.some((item) => !keys.includes(item?.key)))
    throw failure('INVALID_CAPABILITY', '企业套餐只支持企业项目与构建能力')
}

export function assertAvailable(state, grant, now) {
  if (
    !state.enterpriseMode ||
    !Number.isFinite(grant.activatedAt) ||
    grant.status !== 'enabled' ||
    (grant.expiresAt && Date.parse(grant.expiresAt) <= now)
  )
    return
  const domains = (item) => [
    item.domain,
    ...(item.previousBinding?.expiresAt > now ? [item.previousBinding.domain] : []),
  ]
  const requested = domains(grant)
  for (const item of Object.values(state.grants)) {
    if (
      item.id === grant.id ||
      item.status !== 'enabled' ||
      !Number.isFinite(item.activatedAt) ||
      (item.expiresAt && Date.parse(item.expiresAt) <= now)
    )
      continue
    if (domains(item).some((value) => requested.includes(value)))
      throw failure('BINDING_CONFLICT', '该域名已有有效企业授权，请先处理已有绑定', 409)
  }
}

// 运营员沿用原授权入口。实例请求必须显式进入所属产品接口，禁止按凭据回退试探。
export function composeCenter(options, factory) {
  const { store } = options
  const personal = factory(options, false)
  const enterprise = factory(
    {
      ...options,
      store: {
        read: async () => enterpriseView(await store.read()),
        transaction: (callback) => store.transaction((root) => callback(enterpriseView(root, true))),
      },
    },
    true,
  )
  const delegated = {}
  for (const method of [
    'onboardingInfo',
    'reissueCode',
    'preview',
    'update',
    'rotate',
    'completeMigration',
    'deleteGrant',
  ]) {
    delegated[method] = async (id, ...args) => {
      identifier(id)
      const state = await store.read()
      const business = Object.hasOwn(state.enterprise?.grants ?? {}, id)
      if (business && Object.hasOwn(state.grants, id))
        throw failure('GRANT_CONFLICT', '授权编号冲突，请核对记录', 409)
      return (business ? enterprise : personal)[method](id, ...args)
    }
  }
  return {
    ...personal,
    ...delegated,
    enterprise,
    issue: (input, actor) => (input?.modelMode === 'enterprise' ? enterprise : personal).issue(input, actor),
  }
}
