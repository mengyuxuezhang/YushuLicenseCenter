# 企业版接入与回退

企业版与个人版共用运营账号、签名中心和审计。企业版按部署授权，一个部署共享项目数与累计构建次数，一个授权域名对应一家企业，员工上限按整个部署累计计算（企业后台 0.1.22 起执行，旧站需升级）。个人版的 `custom`、`fixed` 与企业版的 `enterprise` 不能相互转换、接续或共用凭据。同一 HTTPS 根地址可以同时绑定两种产品。一个地址同时只允许一个有效企业授权，含迁移重叠期。

## 运营员签发

所有路径均相对 `/api/license-center/v1`，响应沿用[协议 v1](PROTOCOL.md)的 JSON 外层。运营员登录后在签发页面选择企业版、企业套餐和期限，填写部署的 HTTPS 根地址。也可用现有运营员会话按以下顺序操作。

1. `GET /operator/state` 返回合并的 `grants`，根据 `modelMode` 识别产品。企业套餐和能力在 `enterprise.packages` 和 `enterprise.capabilityGroups`。根级套餐和能力只适用于个人版。
2. `POST /operator/grants` 签发，返回 `{grant,code}`。下例生成 30 天试用请求体。实际套餐标识取自上一步，建议附当前 `packageVersion`，防止并发修改。
3. `POST /operator/grants/:id/onboarding` 传空对象，返回 `{text,expiresAt,licenseId}`。生成接入信息会作废先前未使用的激活码。通过安全渠道将 `text` 交给部署管理员，禁止写入日志或工单。已激活的实例通过续期或迁移维护。

```js
const body = {
  modelMode: 'enterprise',
  name: '演示企业',
  domain: 'https://tenant.example.test',
  packageId: 'enterprise',
  expiresAt: new Date(Date.now() + 30 * 86400000).toISOString()
}
```

企业套餐在 `/operator/enterprise/packages` 创建，按 `/:id` 更新或删除，版本检查同原有套餐。只支持 `projects.manage` 和 `builds.create`。初始企业基础套餐允许 1 个项目、10 次构建。额度分别由 `quotas.projects`、`quotas.builds` 控制，取值为 `{mode:'limited',value:N}`、`{mode:'unlimited'}` 或 `{mode:'none'}`。套餐变更同步更新关联授权，保留已用数。

新建或编辑企业套餐时填写「站点员工总上限」，对应 `quotas.seats`，格式为 `{mode:'limited',value:N}`，范围 1 至 100000。签发和续签将已配置的额度写入签名部署证书。旧套餐可在运营台补填额度。只调整某个部署时，可新建专用套餐并切换该部署的套餐。

变更、续期、停用、恢复、撤销、重发、换机与完成迁移沿用 `/operator/grants/:id` 现有路径，服务端按授权记录选择产品。更新须先预览，提交 `expectedVersion` 与 `previewDigest`。迁移允许指定最多 24 小时重叠期，结束后旧凭据不能再续签。恢复失效授权须由服务端提交同产品同部署的 `previousBinding`，保留原业务身份、资源登记和预占记录。

## 企业实例和桌面

`GET /onboarding-keys` 返回 `enterprise:1` 时支持企业接入。其余企业实例接口均为 POST，路径为 `/enterprise/` 加下表中的名称。访问固定可信中心，禁用重定向，不根据失败结果改走个人版路径。

| 名称 | 输入 | data 与校验 |
| --- | --- | --- |
| `activate` | `{code,instanceId,domain,requestId,previousBinding?}` | `{id,credential,certificate}`，重试保留同一个请求编号。实例凭据仅保存在部署服务端 |
| `refresh` | 实例 Bearer 和空对象 | `{grants:[{id,version,certificate}]}`，须核对证书与本地原主体、域名、实例和返回版本一致 |
| `desktop-policy` | `{origin,nonce}`，HTTPS 根地址和随机 32 字节 base64url | `{policy}`，核对原请求的 `nonce` 和 `origin`、主体 `sub`、实例与正整数授权版本。不传实例凭据，不下发个人固定服务商响应公钥 |
| `service-token` | 实例 Bearer 和 `{audience:'enterprise-build'}` | `{token}`，其他用途一律拒绝 |
| `introspect` | 用途令牌 Bearer 和 `{audience:'enterprise-build'}` | 返回用途声明及当前 `grant`、`root`。须核对 `sub===rootId===grant.id`、版本、部署绑定和所需能力 |

企业接入文本沿用 `YUSHU1.` 加 base64url JSON 的外层。先核对可信中心地址及公钥，再校验 `proof` 的 `sub`、`instanceId`、`origin`、`centerUrl` 和激活码 SHA-256 十六进制摘要 `codeDigest`。部署证书须满足 `hierarchy=single`、`level=1`、`status=enabled` 及 `id=organizationId`。

签名协议统一使用 Ed25519、`alg=EdDSA`、`typ=YUSHU-LICENSE` 和可信 `kid`，要求 `protocolVersion=1`、`modelMode=enterprise`。严格校验用途、毫秒时间戳 `iat`、`exp` 和时长上限。接入证明 `enterprise-onboarding` 最长 7 天，部署证书 `enterprise-deployment` 和桌面策略 `enterprise-desktop` 最长 24 小时，构建令牌 `enterprise-build` 最长 60 秒。到期与旧绑定重叠期会缩短相应有效时间。已发离线签名可能在有效期内仍被缓存接受，构建服务必须独立在线核验。

## 构建额度

官方企业构建服务使用企业用途令牌访问 `POST /enterprise/resources/<动作>`。每次都核验当前授权、版本和绑定。授权身份取自可信内省结果，不能接受业务请求自报的主体或额度。

- `usage` 传空对象，返回 `projects` 和 `builds`，各含 `used,quota,limit`。以 `quota.mode` 区分无限与禁用。
- `reserve` 传 `{kind,resourceId,provisional:true}`。类别为 `projects` 或 `builds`，业务层按相同任务复用同一个资源编号，持久化返回的 `reservationId`。
- `status` 按类别和资源编号查询当前记录，未登记返回空值。业务已受理后以原类别、资源编号和预占编号调用 `confirm`。未受理时用相同三个字段调用 `cancel`。
- 已确认构建次数不可释放，任务失败也计入累计使用。项目删除提交后可凭原登记编号调用 `release`。

## 升级与回退

保持授权库、签名身份、公钥、凭据派生密钥和运营员配置不变。原 `licensing_state` 中 `single-agent-v1` 的 JSON 文档按需新增 `enterprise` 对象，内含授权、套餐、激活码、凭据和资源集合。无需 DDL 或重新初始化。

1. 升级前备份状态和签名材料，记录原有个人授权、版本及用量。先切换授权中心及其运营页面，复核个人版续签、桌面和官方服务。为试点部署配置员工上限，核对新证书后再升级企业后台。
2. 回退时暂停企业签发与构建，切回上一版中心及配套页面，保留当前数据库。旧中心不提供企业接口，企业客户端应提示不可用，不能自动改用个人授权。旧版无法检查企业授权编号，暂停手工指定新授权编号。
3. 再升级时复核原企业实例续签、项目与构建用量后恢复业务。直接覆盖为升级前数据库会丢失之后的写入，应避免以此替代代码回退。

本次本地验收范围及个人版快照复核见[开发进度](ENTERPRISE_PROGRESS.md)。

## 新企业部署补充

企业版允许标准化 HTTP(S) 根地址、IP 和自定义端口，中心服务和个人版继续使用 HTTPS。半离线由管理服务转发挑战，保留旧桌面直接复核的兼容路径。完全离线授权签发传 offline=true、指定到期时间和已配置员工上限的企业套餐。运营员向 POST /operator/grants/:id/offline 提交申请 JSON 并将响应中的 certificate 保存为 .ylic。签名用途为 enterprise-offline，仅由离线管理端和桌面端专门验证，不用于在线激活或构建。修改到期时间后需要新申请。停用、删除和降额不能即时撤销已带入隔离网的证书。交付步骤见同级 YushuEnterpriseHub/企业授权与离线交付.md。
