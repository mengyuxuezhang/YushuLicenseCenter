import { createApp, nextTick } from 'vue'
import { expect, it, vi } from 'vitest'
import App from '../src/license-center/App.vue'
import type { CapabilityGroup, Grant, LicensePackage } from '../src/license-center/types'

const groups: CapabilityGroup[] = [
  {
    name: '企业桌面',
    permissions: [{ key: 'builds.create', name: '企业构建', description: '企业客户端构建', planned: false }],
  },
]
const enterprise: LicensePackage = {
  id: 'enterprise',
  name: '企业基础套餐',
  version: 2,
  capabilities: [{ key: 'builds.create', enabled: true, transferable: false, limitValue: 0 }],
  quotas: { projects: { mode: 'limited', value: 1 }, builds: { mode: 'limited', value: 10 } },
}
const personal = { ...enterprise, id: 'standard', name: '个人基础套餐' }
const source: Grant = {
  id: 'legacy',
  name: '个人测试',
  modelMode: 'fixed',
  domain: 'https://example.test',
  instanceId: null,
  version: 1,
  packageId: personal.id,
  packageVersion: personal.version,
  status: 'enabled',
  expiresAt: null,
  quotas: personal.quotas,
  capabilities: personal.capabilities,
}

it('运营员选择企业专属套餐并签发 30 天授权，接入、筛选与管理时不会混入个人套餐', async () => {
  const grants: Grant[] = [source]
  const requests: { url: string; method: string; body: Record<string, unknown> }[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = String(input).split('/operator')[1]!
    const body = JSON.parse(String(options?.body || '{}'))
    const method = options?.method || 'GET'
    requests.push({ url, body, method })
    let data: unknown
    if (url === '/login-challenge') data = { mode: 'totp' }
    else if (url === '/login') data = { token: 'session' }
    else if (url === '/me') data = { displayName: '测试运营' }
    else if (url === '/state')
      data = {
        grants,
        packages: [personal],
        capabilityGroups: [],
        enterprise: { packages: [enterprise], capabilityGroups: groups },
        notices: [],
        audit: [],
      }
    else if (url === '/grants') {
      const grant = { ...source, ...body, id: 'company', usage: { projects: 1, builds: 2 } }
      grants.push(grant)
      data = { grant }
    } else if (url.endsWith('/onboarding')) data = { text: 'YUSHU1.test-only', expiresAt: Date.now() + 60000 }
    else if (url.endsWith('/preview'))
      data = {
        previewDigest: 'before',
        before: grants[1],
        after: { ...grants[1], ...body },
        usage: { projects: 1, builds: 2 },
      }
    else data = {}
    return Response.json({ success: true, data })
  })
  const host = document.createElement('div')
  document.body.append(host)
  const app = createApp(App)
  app.mount(host)
  const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label)!
  const submit = async (selector = 'form') => {
    host.querySelector(selector)!.dispatchEvent(new Event('submit', { cancelable: true }))
    await nextTick()
  }
  const change = async (selector: string, value: string) => {
    const field = host.querySelector<HTMLInputElement | HTMLSelectElement>(selector)!
    field.value = value
    field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input'))
    await nextTick()
  }
  try {
    await vi.waitFor(() => expect(button('登录授权中心')?.disabled).toBe(false))
    await submit()
    await vi.waitFor(() => expect(host.textContent).toContain('个人测试'))
    button('签发授权').click()
    await nextTick()
    const dialog = host.querySelector('dialog')!
    expect(dialog.textContent).toContain(personal.name)
    await change('[aria-label="授权模式"]', 'enterprise')
    expect(dialog.textContent).not.toContain(personal.name)
    expect(dialog.textContent).toContain(enterprise.name)
    await change('dialog input[maxlength="120"]', '企业测试')
    await change('dialog input[type="url"]', 'https://example.test')
    button('设为 30 天').click()
    await nextTick()
    await submit('dialog form')
    await vi.waitFor(() => expect(host.textContent).toContain('企业版接入信息'))
    const issued = requests.find((x) => x.url === '/grants')!
    expect(issued.body).toMatchObject({
      name: '企业测试',
      modelMode: 'enterprise',
      packageId: 'enterprise',
      packageVersion: 2,
    })
    const days = (Date.parse(String(issued.body.expiresAt)) - Date.now()) / 86400000
    expect(days).toBeGreaterThan(29.99)
    expect(days).toBeLessThanOrEqual(30)
    expect(host.querySelector('textarea')?.value).toBe('YUSHU1.test-only')
    button('关闭').click()
    await nextTick()
    const table = host.querySelector('tbody')!
    expect(table.textContent).toContain('构建 2 / 10')
    expect(table.textContent).not.toContain('个人测试')
    button('管理').click()
    await nextTick()
    expect(host.querySelector('dialog input[readonly]')?.getAttribute('value')).toBe('企业版')
    expect(host.querySelector('dialog')?.textContent).not.toContain(personal.name)
    await submit('dialog form')
    await vi.waitFor(() => expect(button('确认保存授权变更')?.disabled).toBe(false))
    expect(requests.find((x) => x.url.endsWith('/preview'))?.body).toMatchObject({
      modelMode: 'enterprise',
      packageId: 'enterprise',
    })
    button('关闭').click()
    await nextTick()
    await change('[aria-label="筛选授权模式"]', 'fixed')
    expect(table.textContent).toContain('个人测试')
    expect(table.textContent).not.toContain('企业测试')
    button('套餐配置').click()
    await nextTick()
    button('企业版套餐').click()
    await nextTick()
    expect(host.querySelector('tbody')?.textContent).toContain('企业基础套餐')
    button('编辑').click()
    await nextTick()
    expect(host.querySelector('dialog')?.textContent).toContain('企业构建')
    await change('[aria-label="每家企业员工上限"]', '5')
    await submit('dialog form')
    await vi.waitFor(() => expect(host.textContent).toContain('企业基础套餐”已保存'))
    expect(requests.find((x) => x.method === 'PATCH' && x.url === '/enterprise/packages/enterprise')?.body)
      .toMatchObject({ quotas: { seats: { mode: 'limited', value: 5 } } })
  } finally {
    app.unmount()
    host.remove()
    vi.unstubAllGlobals()
  }
})
