/**
 * 服务端解析与故障切换。
 *
 * 历史背景：这里曾维护「主站 + 备站」两个地址、每 5 分钟一次 HEAD 探针、按延迟排序的偏好缓存。
 * 三个问题使它成为纯负担：
 *   1. 备站 kv-service.wuyuan.dev 是 CF 反代，已确认不可用，探活成功也没有业务价值；
 *   2. 探针只判 HTTP 可达，不校验响应体，CF 挑战页也会被记为「成功」；
 *   3. 探针结果会把被选中的站钉为 preferred 最长 5 分钟，一次误判就让后续所有请求先打必死站。
 *
 * 现在只保留「一个 provider 对应一个 origin」，以及失败切换的壳（保留公开函数签名，
 * 调用方无需改动）。探针、偏好缓存、延迟排序全部删除。
 */

import { getSetting } from '@/utils/settings'

// 官方云服务只保留唯一可用主站。备站已废弃，不再参与任何探测或回退。
const CLASSWORKS_CLOUD_SERVERS = ['https://kv-service.houlang.cloud']

/**
 * Get the list of servers to try for the given provider.
 * @param {string} provider - The provider type
 * @returns {string[]} Array of server URLs to try
 */
export function getServerList(provider) {
  if (provider === 'classworkscloud' || provider === 'dual-cloud') {
    return [...CLASSWORKS_CLOUD_SERVERS]
  }

  const domain = getSetting('server.domain')
  return domain ? [domain] : []
}

/**
 * Determine whether an error should trigger rotation to the next server.
 * Network errors and 5xx server errors warrant rotation.
 * HTTP 4xx responses mean the server is reachable and should NOT trigger rotation
 * (e.g. 404 simply means the key does not exist on a healthy server).
 * @param {Error} error
 * @returns {boolean}
 */
function shouldRotateOnError(error) {
  if (!error.response) {
    return true
  }
  const status = error.response.status
  return status >= 500
}

/**
 * Try an operation with server fallback.
 *
 * 当前列表只有一个地址，因此这里等价于直接调用；保留该壳是为了让未来重新引入
 * 多 origin 时不需要改调用方。4xx 视为有效应答，立即抛出、不尝试下一个地址。
 *
 * @param {Function} operation - Async function that receives a serverUrl and returns a promise
 * @param {Object} options
 * @param {string} [options.provider] - Provider type (defaults to current setting)
 * @param {Function} [options.onServerTried] - Callback invoked on each attempt
 * @returns {Promise} Result from the first successful server, or throws the last error
 */
export async function tryWithRotation(operation, options = {}) {
  const provider = options.provider || getSetting('server.provider')
  const onServerTried = options.onServerTried
  const hasCallback = typeof onServerTried === 'function'

  const servers = getServerList(provider)
  const triedServers = []
  let lastError = null

  for (const serverUrl of servers) {
    triedServers.push({ url: serverUrl, status: 'trying' })
    if (hasCallback) {
      onServerTried({ url: serverUrl, status: 'trying', tried: [...triedServers] })
    }

    try {
      const result = await operation(serverUrl)

      triedServers[triedServers.length - 1].status = 'success'
      if (hasCallback) {
        onServerTried({ url: serverUrl, status: 'success', tried: [...triedServers] })
      }
      return result
    } catch (error) {
      if (!shouldRotateOnError(error)) {
        triedServers[triedServers.length - 1].status = 'client-error'
        if (hasCallback) {
          onServerTried({ url: serverUrl, status: 'client-error', error, tried: [...triedServers] })
        }
        throw error
      }

      lastError = error
      triedServers[triedServers.length - 1].status = 'failed'
      triedServers[triedServers.length - 1].error = error.message || String(error)
      if (hasCallback) {
        onServerTried({ url: serverUrl, status: 'failed', error, tried: [...triedServers] })
      }

      console.warn(`Server ${serverUrl} failed, trying next:`, error.message)
    }
  }

  if (!servers.length) {
    throw new Error('未配置服务器地址')
  }

  console.error('All servers failed. Tried:', triedServers)
  const error = lastError || new Error('All servers failed')
  error.triedServers = triedServers
  throw error
}

/**
 * Get the effective server URL for the current provider.
 * @returns {string} Server URL
 */
export function getEffectiveServerUrl() {
  const provider = getSetting('server.provider')

  if (provider === 'classworkscloud' || provider === 'dual-cloud') {
    return CLASSWORKS_CLOUD_SERVERS[0]
  }

  return getSetting('server.domain') || ''
}

/**
 * Check if the provider uses the official cloud origin.
 * @returns {boolean}
 */
export function isRotationEnabled() {
  const provider = getSetting('server.provider')
  return provider === 'classworkscloud' || provider === 'dual-cloud'
}
