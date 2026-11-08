// 当前唯一可用主站。备站 kv-service.wuyuan.dev 为 CF 反代，已确认不可用（2026-11 实测）。
export const DEFAULT_KV_SERVER = 'https://kv-service.houlang.cloud'
// 本地后端端口已随 monorepo 调整为 3000（上游 998b29f 修正；此前误为旧的 3030）
export const DEFAULT_LOCAL_SERVER = 'http://localhost:3000'

export const CLOUD_SERVERS = [DEFAULT_KV_SERVER]
