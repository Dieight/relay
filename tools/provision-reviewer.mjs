// Explicit administrator operation after the reviewer-capable Worker is deployed.
// Never rotate an existing identity implicitly or display credentials.
import { api, relayOrigin } from '../public/relay.mjs'
import { read, save, exists } from '../client/vault.mjs'
const id = 'dot-review',
  name = 'Dot · 独立审核'
const protocol = await fetch(relayOrigin() + '/relay.mjs', { redirect: 'error', cache: 'no-store' })
if (!protocol.ok || !(await protocol.text()).includes('review-level'))
  throw Error('生产尚未上线新版审核协议；未创建身份')
const token = read('admin')
const { me, capabilities } = await api(token, '/me')
if (capabilities?.reviewerRole !== true) throw Error('线上服务尚未提供专用审核权限；未创建身份')
if (me.id !== 'admin' || me.role !== 'admin') throw Error('需要账户管理员授权')
const { actors } = await api(token, '/agents')
const remote = actors.find(a => a.id === id)
if (remote) {
  if (remote.role !== 'reviewer' || remote.accountId !== 'relay-home' || !remote.active || !exists(id))
    throw Error('同名身份/本机凭据不匹配，未改动已有身份')
} else {
  if (exists(id)) throw Error('本地身份文件已存在，需人工核实')
  const result = await api(token, '/agents', { id, name, role: 'reviewer' })
  if (result.agent?.role !== 'reviewer') throw Error('服务端未签发专用审核身份；不使用该凭据')
  save(id, result.token)
}
const actual = (await api(read(id), '/me')).me
if (actual.id !== id || actual.role !== 'reviewer' || actual.accountId !== 'relay-home')
  throw Error('专用身份校验失败')
console.log('已有命令包装未改动；由协调者从已批准固定提交运行 node tools/install-wake.mjs 安装本机入口。')
console.log('Verified @dot-review / reviewer，凭据由本机 DPAPI 保存。')
