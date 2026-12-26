import { describe, it, expect, vi } from 'vitest'
import {
  CLOUD_PROVIDERS,
  isCloudProvider,
  hasCloudCredentials,
  needsCloudSetup,
} from '@/utils/cloudConfig'

/**
 * 云端配置就绪判定单测。
 *
 * 约定：cloud provider 但没有 kvToken / siteKey → 「待配置」，
 * 首页 / 心跳 / 常驻通知 / 自动刷新都必须据此跳过云端请求，
 * 直到用户完成配置（settings 变化）后才补加载。
 */
const { mockValues } = vi.hoisted(() => ({ mockValues: {} }))

vi.mock('@/utils/settings', () => ({
  getSetting: (key) => mockValues[key],
}))

const reset = (values) => {
  for (const key of Object.keys(mockValues)) delete mockValues[key]
  Object.assign(mockValues, values)
}

describe('cloudConfig：云端配置就绪判定', () => {
  it('默认 dual-cloud 且没有任何凭据 → 待配置（首启不该发请求）', () => {
    reset({ 'server.provider': 'dual-cloud', 'server.kvToken': '', 'server.siteKey': '' })
    expect(isCloudProvider()).toBe(true)
    expect(hasCloudCredentials()).toBe(false)
    expect(needsCloudSetup()).toBe(true)
  })

  it('空白 Token 不算已配置', () => {
    reset({ 'server.provider': 'kv-server', 'server.kvToken': '   ', 'server.siteKey': '' })
    expect(needsCloudSetup()).toBe(true)
  })

  it('填入 kvToken 后视为已配置', () => {
    reset({ 'server.provider': 'dual-cloud', 'server.kvToken': 'tok_123', 'server.siteKey': '' })
    expect(hasCloudCredentials()).toBe(true)
    expect(needsCloudSetup()).toBe(false)
  })

  it('旧版 siteKey 也算已配置', () => {
    reset({ 'server.provider': 'kv-server', 'server.kvToken': '', 'server.siteKey': 'site_key' })
    expect(hasCloudCredentials()).toBe(true)
    expect(needsCloudSetup()).toBe(false)
  })

  it('本地模式不需要云端配置，也不属于 cloud provider', () => {
    reset({ 'server.provider': 'kv-local', 'server.kvToken': '', 'server.siteKey': '' })
    expect(isCloudProvider()).toBe(false)
    expect(needsCloudSetup()).toBe(false)
  })

  it('所有 cloud provider 在无凭据时都判为待配置', () => {
    expect(CLOUD_PROVIDERS).toEqual(['kv-server', 'classworkscloud', 'dual-cloud', 'dual-server'])
    for (const provider of CLOUD_PROVIDERS) {
      reset({ 'server.provider': provider, 'server.kvToken': '', 'server.siteKey': '' })
      expect(needsCloudSetup()).toBe(true)
    }
  })
})
