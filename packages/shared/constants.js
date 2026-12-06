// 唯一可用主站。2026-12-06 实机复测：/check 200、/kv/_info 200（真实 token）、
// OPTIONS 预检 204 且 ACAO:*。此前 a5977fd 误判其为「已废弃备站」并改到
// kv-service.houlang.cloud，该域名只挂着未配置站点的 openresty 404，无任何后端路由。
export const DEFAULT_KV_SERVER = 'https://kv-service.wuyuan.dev'
// 本地后端端口已随 monorepo 调整为 3000（上游 998b29f 修正；此前误为旧的 3030）
export const DEFAULT_LOCAL_SERVER = 'http://localhost:3000'

export const CLOUD_SERVERS = [DEFAULT_KV_SERVER]
