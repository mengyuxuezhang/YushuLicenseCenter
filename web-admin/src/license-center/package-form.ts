import type { CapabilityGroup, LicensePackage, Quota } from './types'

export function packageDraft(source: LicensePackage) {
  return { name: source.name, projects: { ...source.quotas.projects }, builds: { ...source.quotas.builds }, seats: source.quotas.seats?.value, enabled: source.capabilities.filter(c => c.enabled).map(c => c.key) }
}
function quotaInput(quota: Quota): Quota {
  if (!['none', 'limited', 'unlimited'].includes(quota.mode)) throw new Error('请选择额度类型')
  if (quota.mode !== 'limited') return { mode: quota.mode }
  if (!Number.isSafeInteger(quota.value) || Number(quota.value) < 1) throw new Error('指定数量必须是大于0的整数')
  return { mode: 'limited', value: quota.value }
}
export function packagePayload(draft: Omit<ReturnType<typeof packageDraft>, 'seats'> & { seats?: number }, id: string, version: number, groups: CapabilityGroup[], enterprise = false): LicensePackage {
  if (!draft.name.trim() || draft.name.trim().length > 120) throw new Error('请输入不超过120字的套餐名称')
  if (!groups.length) throw new Error('功能列表尚未加载，请刷新后重试')
  const quotas: LicensePackage['quotas'] = { projects: quotaInput(draft.projects), builds: quotaInput(draft.builds) }
  if (enterprise) {
    const seats = draft.seats
    if (typeof seats !== 'number' || !Number.isSafeInteger(seats) || seats < 1 || seats > 100000)
      throw new Error('每家企业员工上限须为 1 至 100000 的整数')
    quotas.seats = { mode: 'limited', value: seats }
  }
  return { id, version, name: draft.name.trim(), quotas,
    capabilities: groups.flatMap(g => g.permissions).map(p => ({ key: p.key, enabled: draft.enabled.includes(p.key), transferable: false, limitValue: 0 })) }
}
