// Fixed target verification; Cloudflare REST is the source of truth, not latest uploaded version.
import { requireThat } from './guard.mjs'
const fixtureTarget = {
  hostname: 'relay.example.invalid',
  zone: 'example.invalid',
  worker: 'relay-agent-board',
}
export function validateTarget(t) {
  const domain = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/
  requireThat(
    t &&
      typeof t.hostname === 'string' &&
      typeof t.zone === 'string' &&
      domain.test(t.hostname) &&
      domain.test(t.zone) &&
      (t.hostname === t.zone || t.hostname.endsWith('.' + t.zone)) &&
      /^[a-z0-9][a-z0-9-]*$/.test(t.worker),
    'target',
    'Invalid release target',
  )
  return t
}
export class CloudflareRelay {
  constructor(token, fetcher = fetch, target = fixtureTarget) {
    requireThat(!!token, 'credential', '需要由发布协调者安全注入 CLOUDFLARE_API_TOKEN')
    this.target = validateTarget(target)
    this.token = token
    this.fetcher = fetcher
  }
  async call(path) {
    let res, data
    try {
      res = await this.fetcher('https://api.cloudflare.com/client/v4' + path, {
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + this.token },
        signal: AbortSignal.timeout(30000),
      })
      data = await res.json()
    } catch {
      requireThat(false, 'cloud', 'Cloudflare 查询失败')
    }
    requireThat(res.ok && data.success, 'cloud', 'Cloudflare API ' + res.status + '；请核实鉴权和权限')
    return data.result
  }
  async authorize() {
    const { hostname, zone, worker } = this.target
    const zones = await this.call('/zones?name=' + encodeURIComponent(zone))
    requireThat(zones.length === 1 && zones[0].name === zone, 'target', '找不到唯一目标区域')
    this.account = zones[0].account.id
    this.base = '/accounts/' + this.account + '/workers/scripts/' + worker
    const domains = await this.call('/accounts/' + this.account + '/workers/domains')
    requireThat(
      domains.filter(d => d.hostname === hostname && d.service === worker).length === 1,
      'target',
      '域名与 Workers 服务绑定不符',
    )
  }
  async current() {
    await this.authorize()
    const { deployments } = await this.call(this.base + '/deployments')
    const d = deployments?.[0],
      v = d?.versions?.[0]
    requireThat(
      d?.id && d.versions.length === 1 && v.percentage === 100 && v.version_id,
      'remote',
      '线上没有唯一 100% 生效部署，停止发布',
    )
    return { deployment: d.id, version: v.version_id }
  }
  async verifyTag(actual, commit, id) {
    const version = await this.call(this.base + '/versions/' + actual.version)
    // Wrangler deploy --tag / --message are version annotations.
    requireThat(
      version?.id === actual.version &&
        version?.annotations?.['workers/tag'] === commit &&
        version?.annotations?.['workers/message'] === 'relay-release:' + id,
      'marker',
      '线上 Worker 版本与本次发布标记不匹配',
    )
  }
}
