import { getSetting } from '@/utils/settings'

/**
 * 云端（KV）配置就绪判定
 *
 * 背景：默认 provider 是 dual-cloud，未配置时 server.kvToken / server.siteKey 均为空，
 * 但 server.domain 默认指向上游 KV 服务器。若启动阶段照常加载，
 * 会在首次打开（尚未配置）时发出一批注定 401 的请求并刷控制台错误。
 * 约定：云端 provider 但尚无任何凭据 → 视为「待配置」，任何云端请求都不得发出；
 * 配置完成（settings 变化）后再由首页补加载。
 */

/** 需要 KV 云端凭据的 provider（与 dataProvider / kvServerProvider / 心跳判断保持一致） */
export const CLOUD_PROVIDERS = ['kv-server', 'classworkscloud', 'dual-cloud', 'dual-server']

export function isCloudProvider(provider = getSetting('server.provider')) {
  return CLOUD_PROVIDERS.includes(provider)
}

/** 是否已具备云端凭据：KV Token（新）或 siteKey（旧版）任一非空 */
export function hasCloudCredentials() {
  const token = String(getSetting('server.kvToken') ?? '').trim()
  const siteKey = String(getSetting('server.siteKey') ?? '').trim()
  return token !== '' || siteKey !== ''
}

/** 是否处于「待完成云端配置」状态：用云端 provider 但还没有任何凭据 */
export function needsCloudSetup() {
  return isCloudProvider() && !hasCloudCredentials()
}
