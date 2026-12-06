import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// 心跳是 serverReachable 的唯一权威。这里的用例保护四个不变量：
// 1. 只有「连续 2 次」心跳失败才判离线；
// 2. 单次业务失败（noteRequestFailure）绝不能翻转全局状态；
// 3. 心跳打 /check、用裸 fetch、不带任何自定义头（不触发预检、不碰 token）；
// 4. HTTP 200 但响应体不是 status:success 也算失败——CF 挑战页正是这种形态。

const fetchMock = vi.fn()
vi.stubGlobal('fetch', fetchMock)

const { networkStatus } = await import('@/utils/networkStatus')

const HEARTBEAT_URL = 'https://kv.example.com/check'

const okResponse = () => ({ ok: true, json: async () => ({ status: 'success', time: Date.now() }) })

describe('networkStatus 心跳', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    fetchMock.mockReset()
    networkStatus.stopHeartbeat()
    networkStatus.markServerReachable()
  })

  afterEach(() => {
    networkStatus.stopHeartbeat()
    vi.useRealTimers()
  })

  it('连续 2 次心跳失败才判离线（第一次不影响状态）', async () => {
    fetchMock.mockRejectedValue(new Error('Network Error'))
    networkStatus.startHeartbeat(HEARTBEAT_URL)
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(networkStatus.isServerReachable()).toBe(true)
    expect(networkStatus.getHeartbeatFailures()).toBe(1)

    await vi.advanceTimersByTimeAsync(30000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(networkStatus.isServerReachable()).toBe(false)
    expect(networkStatus.isOnline()).toBe(false)
  })

  it('心跳成功即恢复并清零失败计数', async () => {
    fetchMock.mockRejectedValue(new Error('Network Error'))
    networkStatus.startHeartbeat(HEARTBEAT_URL)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(30000)
    expect(networkStatus.isServerReachable()).toBe(false)

    fetchMock.mockResolvedValue(okResponse())
    await vi.advanceTimersByTimeAsync(30000)
    expect(networkStatus.isServerReachable()).toBe(true)
    expect(networkStatus.getHeartbeatFailures()).toBe(0)
  })

  it('业务失败只作为证据，不翻转全局离线状态（负向：修复前会立刻判离线）', () => {
    const unreachableSpy = vi.spyOn(networkStatus, 'markServerUnreachable')
    networkStatus.noteRequestFailure()

    expect(unreachableSpy).not.toHaveBeenCalled()
    expect(networkStatus.isServerReachable()).toBe(true)
    expect(networkStatus.getLastRequestFailureAt()).toBeGreaterThan(0)
  })

  it('任意一次业务成功都把服务器判回可达', async () => {
    fetchMock.mockRejectedValue(new Error('Network Error'))
    networkStatus.startHeartbeat(HEARTBEAT_URL)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(30000)
    expect(networkStatus.isServerReachable()).toBe(false)

    networkStatus.noteRequestSuccess()
    expect(networkStatus.isServerReachable()).toBe(true)
  })

  it('心跳使用裸 fetch：不带自定义头，因此不触发预检、不携带 token', async () => {
    fetchMock.mockResolvedValue(okResponse())
    networkStatus.startHeartbeat(HEARTBEAT_URL)
    await vi.advanceTimersByTimeAsync(0)

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(HEARTBEAT_URL)
    expect(init.method).toBe('GET')
    expect(init.headers).toBeUndefined()
  })

  it('HTTP 200 但响应体不健康（例如 CF 挑战页）也按失败计数', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ status: 'error' }) })
    networkStatus.startHeartbeat(HEARTBEAT_URL)
    await vi.advanceTimersByTimeAsync(0)

    expect(networkStatus.getHeartbeatFailures()).toBe(1)
  })
})
