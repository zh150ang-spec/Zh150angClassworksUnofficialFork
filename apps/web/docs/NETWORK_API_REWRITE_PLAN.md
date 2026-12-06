# Classworks 网络与 API 重写实施方案

> **版本**：v1.1（2026-11-08，首次升级改为向导 + 全量升级）  
> **代码基线**：`133850b`（`chore: 全仓依赖大升级（Node 26 / pnpm 12 / 全部包至最新稳定版）`）  
> **状态**：方案定稿，**本轮不执行代码改动**  
> **决策变更**：2026-11-08 用户拍板，首次升级不再采用“只拉元数据 + 分层水合”，改为**阻塞式升级向导 + 一次性全量下载**；覆盖范围见 §1.4。  
> **证据文档**：`NETWORK_RELIABILITY_DESIGN.md`（以下简称“取证文档”）  
> **权威关系**：
>
> - 取证文档负责“当前代码发生了什么、哪些结论已被证实、哪些仍无法证实”。
> - 本文件负责“准备怎么改、请求归谁、数据如何落盘、如何迁移与验收”。
> - 两份文件冲突时，**实施细节以本文件为准**；本文件没有覆盖的取证事实仍以取证文档为准。
> - 本文件明确覆盖取证文档的多项实施决策：固定 15 秒对账、固定 30 秒心跳、对数组文档也可能加顶层 `schema` 的默认假设、五种 provider 直接穿透业务。覆盖原因写在 §1.3。

---

## 目录

1. [结论与最终决策](#1-结论与最终决策)
2. [现状基线](#2-现状基线)
3. [目标与不可破坏的不变量](#3-目标与不可破坏的不变量)
4. [目标架构与模块所有权](#4-目标架构与模块所有权)
5. [请求与 API 分配](#5-请求与-api-分配)
6. [本地数据、文档格式与事务](#6-本地数据文档格式与事务)
7. [同步内核算法](#7-同步内核算法)
8. [冲突、删除与并发上限](#8-冲突删除与并发上限)
9. [HTTP 传输层契约](#9-http-传输层契约)
10. [技术选型：采用与拒绝](#10-技术选型采用与拒绝)
11. [可选后端 v2 接口设计](#11-可选后端-v2-接口设计)
12. [迁移与实施顺序](#12-迁移与实施顺序)
13. [测试矩阵与负向验证](#13-测试矩阵与负向验证)
14. [观测、性能预算与验收](#14-观测性能预算与验收)
15. [风险登记与发版回滚](#15-风险登记与发版回滚)
16. [附录](#16-附录)

---

## 1. 结论与最终决策

### 1.1 一句话方案

**IndexedDB 是用户可见数据的唯一本地真相；所有业务文档写入先落本地事务，再由唯一的 SyncEngine 通过薄 Fetch 传输层后台上行；Socket 只提供单键失效信号；云端官方 KV 是跨设备汇聚点，不再位于交互关键路径。**

这不是“把 Axios 换成另一个请求库”。真正要消灭的是同一份数据存在四套网络触发器和三套状态判断：

- 页面 `downloadData()`；
- 实时频道收到任意事件后 `downloadData()`；
- 自动刷新 `downloadData()`；
- 后台同步按 key 存在性做三阶段扫描；
- 传输层、`retryOperation`、`backgroundSync` 又各自重试；
- `networkStatus`、组件自身的 loading/offline 状态、`state.synced` 再各自判断能不能刷新。

### 1.2 最终决策表

| 编号 | 决策           | 结论                                                                                                                                               | 主要原因                                                                                          |
| ---- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| D-01 | 业务数据真相   | 本地 IndexedDB 为交互真相；云端是远端副本与跨设备汇聚点                                                                                            | 保存不再等待网络，离线可用，避免远端抖动直接造成 UI 卡顿                                          |
| D-02 | 网络所有权     | **常规业务文档读写只能由 SyncEngine；首次全量升级的只读下载只能由 UpgradeService；`_token/_info` 只由 SessionService，`/check` 只由 Connectivity** | 各域一个决策点；升级是一次性只读任务，不能混进常规调度器，也不能让组件直连                        |
| D-03 | 传输实现       | 原生 Fetch + 自建 `httpClient`；迁移完成后 web 侧移除 Axios                                                                                        | 不再使用会隐式重试、改错、附加全局状态的拦截器；`AbortSignal` 与错误分类显式化                    |
| D-04 | 查询库         | **v1 不引入 TanStack Query / Pinia Colada**                                                                                                        | 业务读全部走本地后，只剩会话级少量请求；引入通用查询缓存会成为第二套真相与第二套调度              |
| D-05 | 写入模型       | 本地事务 + 持久 outbox + 单键合并 + 后台 RMW                                                                                                       | 页面关闭不丢待同步内容；避免每次编辑直接打服务器                                                  |
| D-06 | 实时模型       | Socket.IO 为主通道，`kv-key-changed` 仅作为单键失效信号；重连补历史后仍对账                                                                        | Socket.IO 默认至多一次投递，历史只存在内存，不能把“收到事件”当成可靠复制                          |
| D-07 | 对账节奏       | Socket 正常且可见：60 秒；断连：15 秒；隐藏：暂停；恢复可见/联网：立即一次                                                                         | 保留推送实时性，同时去掉“保险式高频轮询”；旧固定 15 秒会使静置请求增至约 240 次/小时              |
| D-08 | 心跳           | **取消固定 30 秒心跳**；`/check` 只在启动、恢复、请求失败证据后按退避探测                                                                          | `/check` 不查数据库，但固定轮询仍制造无意义网络负载；Socket 已连接本身就是可达证据                |
| D-09 | 删除语义       | 对象文档内删除使用 tombstone；数组文档只能整组覆盖；整键删除只由显式管理操作触发                                                                   | 旧 `additiveMerge` 的并集会把删除项重新加回；数组无法携带隐藏元数据；KV 整键删除没有 changed 记录 |
| D-10 | 格式治理       | 对象型业务文档可用顶层 `schema`；数组型文档**不强行包信封**，由 key 级 normalizer 处理                                                             | 数组无法携带顶层 `schema`，强行包装会直接破坏旧客户端                                             |
| D-11 | Provider       | 对外配置一次性收口到 `local` / `synced(origin)` 两种运行语义                                                                                       | 五种模式穿透业务制造分支；云单存储的“内存暂存、刷新即丢”不应继续保留                              |
| D-12 | 后端           | 生产继续使用官方 KV v1；可选的强一致 v2 只在自有后端时实施                                                                                         | 本仓库不控制官方服务端协议；不能把不可部署的设计当成上线依赖                                      |
| D-13 | 发版           | 一个版本内直接换轨；不在运行时长期保留新旧两套读写                                                                                                 | 双轨会同时写同一份 KV，放大覆盖、冲突和假变更                                                     |
| D-14 | Service Worker | 业务 API、WebSocket、健康检查**永不进入运行时缓存**                                                                                                | 跨域 `NetworkFirst(10s)` 可在请求挂起时返回旧 200，且缓存键隔离不足                               |
| D-15 | 观测           | 每个请求必须带 phase、trigger、endpoint、outcome、attempt；禁止记录 token/body                                                                     | 没有请求归因就无法证明“重复请求消失”，也无法定位下一次回退                                        |
| D-16 | 首次升级       | **阻塞式向导 + 一次性全量下载**；完成前禁止写入和上传，向导不可永久关闭                                                                            | 全量副本消除冷键/懒水合分支，数据模型更简单；显式向导让一次性时间和流量可见、可断点续跑           |

### 1.3 本文件对取证文档的修订

| 取证文档原决策                           | 本文件修订                                                  | 修订理由                                                                                         |
| ---------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| §6.1 #6：T = 15 秒，大屏可退 30 秒       | 正常 60 秒；断连 15 秒；隐藏暂停                            | 推送正常时 15 秒轮询纯属重复；60 秒只承担“推送静默丢失”的兜底，不负责正常实时性                  |
| §6.1 #8：心跳改用 `/check`，仍固定 30 秒 | 不设固定心跳；事件驱动探测                                  | `/check` 不占读配额、不查 DB，但网络请求本身仍有成本；Socket 已连接时固定探测没有新增信息        |
| §5.2：云端文档加顶层 `schema`            | 仅对象型文档；数组型按 key 归一化                           | `classworks-list-*`、`es_list`、`notification-list` 等为数组，无法携带字段；加信封会破坏旧客户端 |
| §6.1 #13：只实现 `kv-local` 与 `dual-*`  | 旧配置全部映射到 `local` / `synced`，云单存储也获得本地副本 | 不保留“刷新即丢”的语义，同时避免把五种分支带进新内核；需在发布说明中明确这是有意变更             |

取证文档中关于 K=15、无 CAS、无可靠删除变更流、ETag 不可被跨域 JS 读取、`_keys.total_rows` 不可用于分页、旧客户端会抹掉未知顶层字段等结论继续有效。

### 1.4 决策变更：首次升级改为向导 + 全量升级

此前方案为了压低升级首日请求，选择“全量只拉元数据、按 active key 分层水合”。该设计会引入 `remoteIndex`、`remoteEverSeen`、`remoteDirty`、`ensureFresh()`、冷/热键分支和“打开时才校验”的多种中间态，和“IndexedDB 是唯一真相”冲突：同一份数据是否已下载，取决于用户是否打开过，读路径必须长期保留“可能没有值”的分支。

用户明确选择：**首次升级用阻塞向导完成一次性全量下载，不保留分层水合。** 本文件据此覆盖此前的水合设计，影响范围：

- §6.2 删除 `remoteIndex`、`remoteEverSeen`、`remoteDirty`；
- §7.4 以“升级门 + 全量升级”替换“分层水合”；
- §12、§13、§14 的迁移、测试、验收同步改为全量升级口径。

代价与边界：升级需要 `ceil(N/100) + N` 次读请求和约一份完整数据的本地空间；因此必须提供进度、断点续跑、限速退避和“稍后只读”。升级完成后所有 key 都是热键，不再有冷键读取路径。**这是一次性成本换长期简单性**，不是把全量下载重新塞回日常同步。只读仅限首次升级未完成期间；`upgradeCompletedAt` 写入后立即恢复离线编辑与 outbox。

---

## 2. 现状基线

### 2.1 当前请求源全景

下表将“谁会发请求”按真实代码入口列出。频率以默认配置和静置、可见、已配置 token 为前提；详细测量见取证文档 §1.12。

| 请求源           | 当前实现证据                                                                                                 | 端点 / 频率                                             | 问题归类                                                                     | 新方案处置                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------- |
| 固定心跳         | `App.vue:67-88`、`networkStatus.js:80-113,253-260`                                                           | `GET /kv/_info`，30 秒，约 122 次/小时                  | 认证/限流故障被误判为离线；每 30 秒触发一次 DB 查询；占静置请求约 78%        | 删除固定心跳，改事件驱动 `/check`                 |
| 主备轮换探针     | `serverRotation.js:10-13,72-140`                                                                             | 每轮后台同步前 `2 × HEAD /check`，约 8～14 次/小时      | 备站已知不可用；探针未校验响应体，可能把坏站钉为首选                         | 删除自动轮换；每个配置只有一个有效 origin         |
| 后台三阶段同步   | `backgroundSync.js:123-276`、`main.js:86-96`                                                                 | `GET /kv/_keys` + N 次 `GET /kv/:key`，600～1200 秒     | 键存在性不是版本；只补缺失键，已有键远端更新永不下行；`_keys` 分页总数错误   | 由清单对账替换；不再枚举 `_keys`                  |
| 定时自动刷新     | `useAutoRefresh.js:45-51`                                                                                    | 默认关闭；开启后 `downloadData()` + `notification-list` | 无条件整份覆盖 UI，和 Socket 重复                                            | 删除该触发器；统一对账/失效                       |
| Socket 推送      | `useRealtimeChannel.js:76-139`                                                                               | 任意相关事件 → 800ms 去抖 → `downloadData()`            | 只认当天键；丢弃 `updatedAt`/`action` 细节；自回显与远端更新不区分；全量拉取 | 精确单键失效；批量事件合并成一次对账              |
| 编辑前刷新       | `index.vue:1410-1417`                                                                                        | 每次打开编辑框前 `GET classworks-data-DATE`             | 把网络等待塞入编辑路径；同日多科目编辑重复拉取                               | 读本地；如数据陈旧，后台对账，不阻塞编辑          |
| 首屏数据         | `index.vue:1084-1131,1133-1267`                                                                              | 当天 board + 配置 + 考试 + 通知                         | 阻塞 `dataReady`；网络慢直接导致首屏空                                       | 先渲染本地；同步后台进行                          |
| 直接拉 `_token`  | `useTokenDisplay.js:91`、`StudentNameManager.vue:158`、`HomeworkGrid.vue:393`、`ReadOnlyTokenWarning.vue:82` | 首屏 2～4 次                                            | 组件绕过 provider，in-flight 去重失效                                        | 会话仓库单飞 + 持久缓存；只在 token 变化时失效    |
| 直接拉 `_info`   | `App.vue:79` 心跳、`index.vue:1063-1082`                                                                     | 首屏 2 次                                               | 心跳与设备信息加载职责混淆                                                   | 一次 session 获取；`/check` 只测可达              |
| 直接拉列表键     | `index.vue:1352-1362`、`StudentNameManager.vue:158-192`                                                      | 首屏 `classworks-list-main` 2 次                        | 组件直连绕过仓库                                                             | 本地仓库；单键事件失效                            |
| 考试数据         | `examStore.js:13-51`、`index.vue:1122-1127`                                                                  | `es_list` + 每场考试 `es_<id>`                          | 先列表后逐项，容易 N+1；store 内自带半套去重                                 | 本地文档 + 单键失效                               |
| 通知列表         | `usePersistentNotifications.js:27-52`                                                                        | 初次 + 自动刷新 + Socket 事件                           | 已存在远端键却每次全拉                                                       | 本地文档 + 单键失效                               |
| 设置诊断         | `DataProviderSettingsCard.vue:211-293`                                                                       | 用户点击 `/check`，裸 Axios 无显式超时                  | 可能长期挂起；轮换会额外探测                                                 | 统一 `httpClient`，3 秒超时                       |
| 第三方一言       | `HitokotoCard.vue:135`、`HitokotoSettings.vue`                                                               | 默认 300 秒，约 12 次/小时                              | 与 KV 网络状态耦合；隐藏页仍轮询                                             | 独立 AuxiliaryService，隐藏暂停、失败指数退避     |
| Service Worker   | `src/sw.js:158-174`                                                                                          | 所有跨域请求进入 `NetworkFirst(10s)`                    | 业务 API 可能命中旧 200；与请求库无关                                        | 禁止 API/WS 进入 SW 运行时缓存                    |
| 设备/账号认证    | `FirstTimeGuide.vue:494-512`、`DeviceAuthDialog.vue:145`                                                     | 用户主动触发                                            | 混在通用 Axios 中                                                            | 保留 AuthService，显式用户动作                    |
| 全量同步 / 迁移  | `dataProvider.js:710-800`、`CloudMigrationDialog.vue:221-296`                                                | 用户点击；`_batchimport`                                | 直写绕过 RMW；批量导入不广播                                                 | 改为显式维护任务；导入后触发对账；不参与日常同步  |
| 数据库管理页状态 | `KvDatabaseCard.vue:759,816`、`dataProvider.js:803-848`                                                      | 打开设置页时可全量枚举云端键                            | 管理页也会制造大请求；状态查询与实际数据同步混在一起                         | 状态只读本地 documents/outbox；目录刷新是手动动作 |

Sentry、Clarity、字体/声音/UAF 静态资源不属于业务 API，不进入 SyncEngine 的请求预算；但它们也必须遵守“不缓存 API、不带 token、不把用户数据写进监控事件”的边界。`debug-*` 页面只做开发诊断，不得出现在正常生产请求链。

### 2.2 当前首屏与编辑链路

```text
首屏 mounted
├─ initializeData
│  ├─ GET classworks-data-DATE          ← 关键路径等待网络
│  ├─ GET classworks-config-subject     ← 关键路径
│  └─ GET classworks-list-main          ← 关键路径
├─ Promise.all
│  ├─ GET /kv/_info
│  ├─ GET /kv/_token
│  ├─ join Socket room
│  ├─ GET notification-list
│  └─ namespace check
├─ examStore: GET es_list + GET es_<id> × N
└─ 其它卡片直连: GET /kv/_token 等

编辑
├─ 可选：GET classworks-data-DATE       ← 再次整份下载
├─ 修改 Vue reactive 对象
└─ 2 秒 debounce
   └─ dataProvider.saveData
      ├─ 本地写
      ├─ 网络 RMW: GET + POST
      └─ 失败后 enqueue + 立即全局 mark offline
```

结果是：**网络耗时被放在首屏和编辑入口；后台又持续用另一套机制扫描同一批 key；Socket 再触发第三套全量下载。**

### 2.3 为什么“仅升级 Axios”无法解决

1. `axios.js:27-132` 的拦截器同时承担鉴权、限流 UI、耗时日志、重试、错误文案和全局副作用。换成 Fetch 而不改所有权，只会把这些逻辑重新手写一遍。
2. `dataProvider.js:318-604` 的读取在双模式下总是 `Promise.all([local, server])`，即使本地已有可用数据也等待服务器。
3. `backgroundSync.js` 与 `useRealtimeChannel.js` 都会修改本地或 UI，却没有共同的版本基线。
4. `networkStatus.js` 用全局布尔表达“浏览器在线 / 服务可达”，无法表达“认证失败 / 限流 / Socket 已连但 HTTP 不通 / 本地待同步”。
5. 组件直接导入 Axios 的 10 余处绕过 provider 去重，换传输库不会自动收口。

### 2.4 现有测试基线

- 2026-11-08 执行 `pnpm --filter @classworks/web run test`：**11 个测试文件、88 个测试全部通过，耗时 5.49 秒**。
- 现有测试主要覆盖错误码保真、RMW fail-closed、离线队列、退避阶梯、跨标签租约、SW 更新时序；**没有覆盖真实浏览器中的重复请求、SW API 缓存、多标签 leader、outbox ACK 竞争**。
- 新方案必须保留现有有效断言，并新增本文件 §13 的测试；不能以“测试全绿”代替请求次数与浏览器行为验证。

---

## 3. 目标与不可破坏的不变量

### 3.1 产品目标

1. 用户编辑、切换日期、打开弹窗不再等待业务网络请求。
2. 同一份远端资源在同一时刻最多一个在途 GET。
3. 静置可见状态不再出现固定心跳、自动轮换探针、`_keys` 枚举和重复 `_token`。
4. Socket 正常时，远端变化通常 2 秒内可见；推送静默丢失时，最迟 60 秒由兜底对账发现。
5. 断网、刷新、关闭页面后，本地已提交内容不丢；恢复后自动上行。
6. 多端冲突不自动覆盖、不静默吞掉，用户能用业务语言做三选一。
7. 任何请求都能回答“谁触发、为什么、属于哪个阶段、结果如何”。

### 3.2 非目标

- 不在本轮实现强一致分布式事务。
- 不保证旧客户端永不覆盖新字段；只能在可观测范围内降低概率。
- 不把 Socket 当作可靠消息队列。
- 不把 Service Worker 后台同步当作可靠的“关页后仍会发送”机制。
- 不建设自有 BFF 代理官方 KV；生产仍直连官方服务。
- 不引入 CRDT、Yjs、Automerge 或服务端合并。
- 不重做聊天、紧急通知等 Socket 应用事件的投递语义；本轮只接管 KV 数据的失效与对账。

### 3.3 不可破坏的不变量

| 编号   | 不变量                                                                                      | 可执行断言                                                                                             |
| ------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| INV-01 | 用户数据先成功写本地，才能向 UI 报保存成功                                                  | 断网、服务器 500、POST 超时三种情况下 `commit()` 仍成功且 `outbox` 有记录                              |
| INV-02 | 页面组件不得直接调用业务 API                                                                | 架构守卫扫描到 `axios`、`fetch('/kv...')`、`httpClient` 非白名单导入即失败                             |
| INV-03 | 同一 key 同时最多一个写任务；同一资源最多一个在途读                                         | 100 次并发读只产生 1 次底层请求；同一 key 写队列长度为 1                                               |
| INV-04 | 传输层绝不自动重试；重试只能发生在调度层且有尝试上限                                        | 注入 500，`httpClient` 只调用一次；调度测试验证有界退避                                                |
| INV-05 | 没有三方基线，不得合并并写回云端                                                            | 远端变化且本地 dirty 时只进入冲突流程，不产生 POST                                                     |
| INV-06 | 任何未知 schema / 未知形状不得自动写入                                                      | 未知版本输入返回 `SCHEMA_UNSUPPORTED`，outbox 保持冻结                                                 |
| INV-07 | 业务 API、Socket、`/check` 不得进入 SW 缓存                                                 | 预置毒化缓存后，API 请求仍必须到达网络；负向测试需先证明检测会失败                                     |
| INV-08 | 401/403/429 不得被解释为服务器不可达                                                        | 状态机分别进入 `unauthorized`、`forbidden`、`rate_limited`，不进入 `unreachable`                       |
| INV-09 | 取消不得被算作失败，也不得触发离线/重试                                                     | Abort 后请求日志为 `cancelled`，outbox 不变，UI 无错误提示                                             |
| INV-10 | 切换 token / namespace 后旧 outbox 不得上传到新 namespace                                   | outbox 项带 partitionId；不匹配时暂停并提示                                                            |
| INV-11 | 整键删除和文档内删除是两种语义                                                              | 文档内删除产生 tombstone；只有显式管理操作才调用 `DELETE /kv/:key`                                     |
| INV-12 | 任何周期任务都要能被隐藏页面、断网、租约丢失或配置变化中止                                  | 统一 `AbortController`，取消后不再有新请求                                                             |
| INV-13 | 应用远端结果本身不得创建 outbox，也不得触发自动保存                                         | `applyRemote()` 只写 `documents` 并广播；outbox 只能由用户 commit、冲突决议或显式 policy mutation 产生 |
| INV-14 | 首次全量升级不得把“远端没有”当删除，也不得自动批量上传本地独有键                            | 升级测试断言无删除、无批量 POST、`localOnly`/quarantine 可见                                           |
| INV-15 | 未提交草稿必须绑定打开编辑时的 base；远端变化不得静默覆盖草稿，也不得让草稿伪装成基于新版本 | 打开编辑 → 远端同 key 变化 → 本地保存必须冲突或安全三方合并，不能直接 POST 覆盖                        |
| INV-16 | 升级门未完成时不得写入云端，也不得允许创建 outbox                                           | 编辑入口被拦截并重开向导；SyncEngine 不启动上传；测试断言 POST=0                                       |
| INV-17 | 全量升级必须断点续跑、幂等，且只有校验通过才写完成标记                                      | 50% 中断后续跑不重复文档/outbox；校验失败保持未完成并可重试                                            |

---

## 4. 目标架构与模块所有权

### 4.1 总览

```mermaid
flowchart TB
    UI["页面 / 组件 / Pinia 视图状态"] -->|命令与订阅| Repo["DocumentRepository"]
    UI -->|只读状态| Status["SyncStatusStore"]
    Repo -->|单事务| DB[("IndexedDB\n文档 / outbox / 冲突 / 索引")]
    Sync["SyncEngine\n唯一业务请求调度者"] -->|读基线 / 提交远端结果| Repo
    Sync --> Outbox["Outbox\n持久待上行"]
    Outbox --> DB
    Sync --> Http["httpClient\nFetch / 超时 / 取消 / 错误分类"]
    Sync --> RT["RealtimeBridge"]
    RT --> Socket["Socket.IO"]
    Http --> KV["官方 KV API"]
    Socket --> KV
    Session["SessionService\n单飞 + TTL"] --> Http
    Auth["AuthService\n用户主动认证"] --> Http
    Hitokoto["AuxiliaryService\n一言等第三方"] --> External["第三方 API"]
    SW["Service Worker"] -. 仅静态资源 .-> Assets["App Shell / JS / CSS / 图片 / 声音"]
```

### 4.2 模块与职责

| 模块（建议路径）                              | 单一职责                                                          | 禁止事项                                         |
| --------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------ |
| `src/api/httpClient.js`                       | 发请求、组合超时/取消、解析响应与限流头、产出结构化错误、请求观测 | 不重试、不改业务状态、不读写本地仓库、不决定离线 |
| `src/api/kvApi.js`                            | 官方 KV 端点函数：manifest、get、metadata、post、delete、batch    | 不缓存、不做业务合并、不访问组件                 |
| `src/api/sessionApi.js`                       | `_token`、`_info`、`/check`、认证端点                             | 不拉业务文档                                     |
| `src/api/sessionService.js`                   | 会话单飞、10 分钟 TTL、token 变更失效、分区标识                   | 不额外持久化 token 明文、不进入 SyncEngine 调度  |
| `src/data/syncDatabase.js`                    | 打开新 DB、迁移、事务封装、版本结构                               | 不解释业务字段                                   |
| `src/data/documentRepository.js`              | 本地文档读写、订阅、outbox 原子提交、冲突持久化                   | 不发网络、不做 UI 提示                           |
| `src/data/documentNormalizer.js`              | 按 key 归一化、schema 版本、tombstone、深比较                     | 不读全局 setting、不发请求                       |
| `src/sync/syncEngine.js`                      | 唯一调度器：优先级、租约、可见性、在线状态、退避、取消            | 不做字段级业务渲染                               |
| `src/sync/outboxRunner.js`                    | 单键上传状态机、RMW、ACK、未知结果恢复                            | 不调度全局定时器                                 |
| `src/sync/reconcileService.js`                | 元数据窗口、K 扩窗、全量审计、单键拉取、批量合并                  | 不直接覆盖 UI                                    |
| `src/sync/realtimeBridge.js`                  | join/leave、事件去重、单键/批量失效、历史补拉                     | 不直接调用 `downloadData()`                      |
| `src/sync/conflictService.js`                 | 三方差异、冲突记录、用户决议、冻结/解冻                           | 不自动写云端                                     |
| `src/sync/connectivity.js`                    | 浏览器、Socket、API、认证、限流的分段状态与探测                   | 不维护一个模糊的全局 `isOnline`                  |
| `src/sync/upgradeService.js`                  | 升级门、预检、全量下载、断点、校验、完成标记                      | 不处理常规增量同步、不写 UI 状态                 |
| `src/components/onboarding/UpgradeWizard.vue` | 阻塞向导、进度、只读切换、失败恢复                                | 不直接发请求、不直接写 IndexedDB                 |
| `src/stores/documents.js`                     | 把仓库快照投影成 Vue 只读状态                                     | 不发请求、不写 IDB                               |
| `src/stores/syncStatus.js`                    | 待同步数量、冲突、各分段状态                                      | 不代表业务数据真相                               |
| `src/stores/session.js`                       | 展示用会话信息（名称、角色、只读）                                | 不复制 token 到查询键或 URL                      |

### 4.3 依赖方向

```text
UI → stores / repository
stores → repository subscription
syncEngine → repository + outbox + api + connectivity + realtimeBridge
upgradeService → repository + api + connectivity（只读）
outboxRunner → repository + api
reconcileService → repository + api
realtimeBridge → 注入的 invalidate 回调（不 import syncEngine，避免依赖环）
httpClient → 无业务依赖
```

必须满足：

- 只有 `httpClient.js` 可以直接调用原生 `fetch`（`uaf`、`sw.js`、静态文件加载器在显式白名单中）。
- 只有 `kvApi.js` 知道 `/kv/*` 路径和参数。
- 只有 `documentRepository.js` 可以写 `documents` / `outbox` / `conflicts`。
- 只有 `syncEngine.js` 可以决定常规业务请求；`upgradeService.js` 只能决定升级窗口的全量只读请求。
- 任何反向 import（`httpClient → store`、`repository → syncEngine`）都视为架构缺陷。

### 4.4 启动顺序

```text
1. 同步读取 localStorage 设置（不含网络）
2. 打开/迁移 IndexedDB；导入旧库（只读、分批、可续跑）
3. 从本地投影首屏，dataReady 只代表“本地可读”
4. 若为 synced 模式：
   a. 读取持久会话快照（角色可暂用旧值）
   b. SessionService 单飞 GET /kv/_token
   c. 校验 partition；不一致则暂停同步并提示切 namespace
   d. 检查升级门；未完成则显示向导并停止后续同步（见 §7.4）
   e. 建立 Socket、join token（仅升级完成后）
5. 启动 SyncEngine：
   a. 有 outbox：先确认远端基线再上传
   b. 首次/超过 24h：全量审计（清单 + 变化键取值）
   c. 否则：窗口对账
6. 后台加载账户信息、考试详情、通知等非首屏数据
7. 触发一次 UI 刷新，仅替换受影响 key 的投影
```

首屏**不等待** `/kv/_info`、`/kv/_token`、`classworks-data-*` 或任何考试详情。首次安装且本地完全为空时：升级门判定 `total_rows=0` 才显示空态；`total_rows>0` 进入升级向导并显示明确进度，不把空对象当成确认无数据。

---

## 5. 请求与 API 分配

### 5.1 官方 v1 端点职责矩阵

本矩阵只描述当前可用契约；生产服务端仍由官方部署，本仓库不修改其行为。

| 端点                              | 语义                                               | 鉴权 / 限制                    | 新方案唯一调用者                                 | 调用策略                                              |
| --------------------------------- | -------------------------------------------------- | ------------------------------ | ------------------------------------------------ | ----------------------------------------------------- |
| `GET /check`                      | 进程存活、服务器毫秒时间                           | 无鉴权、无限流、无 DB          | Connectivity                                     | 启动/恢复/失败证据后；3 秒超时；不固定轮询            |
| `GET /kv/_info`                   | 设备与关联账号                                     | token；读 1024/分；DB 查询     | SessionService                                   | 每分区一次，缓存 10 分钟；账户刷新可手动              |
| `GET /kv/_token`                  | token 角色、deviceType、isReadOnly、设备/namespace | token；读限流；DB 查询         | SessionService                                   | 每 token 指纹一次，缓存 10 分钟；401/配置变化失效     |
| `GET /kv/`                        | key + `metadata.updatedAt` 清单                    | token；读限流；DB 列表 + count | UpgradeService / ReconcileService                | 升级与全量审计分页 100；窗口 15；参数固定             |
| `GET /kv/:key`                    | 文档值                                             | token；读限流；DB 查询         | UpgradeService / ReconcileService / OutboxRunner | 升级全量取值；仅变化键；RMW 读取；冲突取证            |
| `GET /kv/:key/metadata`           | 单键元数据                                         | token；读限流；DB 查询         | ReconcileService                                 | 候选删除复核、事件时间戳缺失时补证                    |
| `POST /kv/:key`                   | 无条件整文档 upsert                                | token；写 512/分；DB；广播     | OutboxRunner                                     | 本地提交后后台执行；每次发送前确认基线                |
| `DELETE /kv/:key`                 | 整键删除                                           | token；删 256/分；广播         | 管理任务/显式用户动作                            | 不用于业务条目删除；不与 outbox 混用                  |
| `POST /kv/_batchimport`           | 事务批量 upsert                                    | token；批 128/分；**不广播**   | 维护任务                                         | 仅导入/迁移；完成后强制全量对账                       |
| `GET /kv/_keys`                   | 键名列表                                           | token；读限流                  | **禁止**                                         | `total_rows` 是当页长度，分页会永久漏键               |
| Socket `join-token` / `leave-all` | 房间管理                                           | token                          | RealtimeBridge                                   | 连接/重连/配置变化                                    |
| Socket `get-event-history`        | 内存事件历史（最多 1000，无 since）                | 已加入设备房间                 | RealtimeBridge                                   | 短断线取 1000 并去重；不假定“最近 N 条”；长断线用对账 |
| Socket `kv-key-changed`           | 单键变更信号                                       | 房间广播                       | RealtimeBridge                                   | 只作失效；不携带值，不足以完成复制                    |

#### 5.1.1 非 KV 平面边界

大屏是数据终端，不是管理后台。端点按平面隔离，避免一个通用 `request()` 把管理、认证、运维请求混进 SyncEngine：

| 平面       | 代表性端点                                                      | 调用者                                      | 规则                                                        |
| ---------- | --------------------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------- |
| 认证平面   | `POST /devices`、`POST /apps/auth/token`                        | AuthService                                 | 仅用户明确点击认证/首次引导时调用；不自动重试、不进后台队列 |
| Token 自助 | `POST /apps/tokens/:token/set-student-name`、`set-teacher-name` | 用户主动编辑                                | 属于用户动作；不作为周期同步；失败展示业务错误              |
| 管理平面   | `/apps/*` 管理、`/devices/*` 管理、`/accounts/*`                | dashboard + Cookie/JWT                      | 大屏 token 不应调用；即使调用也不进入业务同步链路           |
| 数据平面   | `/kv/*`                                                         | SyncEngine + UpgradeService（会话端点除外） | 业务读写的唯一入口；升级窗口只读、0 写                      |
| 运维平面   | `/metrics`、`/check`                                            | 监控 / Connectivity                         | `/metrics` 需要运维权限；`/check` 只做可达性                |
| 外部辅助   | 一言、诗词等第三方                                              | AuxiliaryService                            | 独立 origin、独立超时与退避；不得改变 KV 在线状态           |

`/kv/_info` 和 `/kv/_token` 虽然路径在数据平面，但只由 SessionService 调用；它们的响应不能触发业务文档刷新。

### 5.2 请求所有权矩阵

| 用户/系统场景     | 允许的本地动作                         | 允许的网络动作                                               | 明确禁止                               |
| ----------------- | -------------------------------------- | ------------------------------------------------------------ | -------------------------------------- |
| 打开首页          | 读本地 board、配置、列表               | 无业务网络；后台启动对账                                     | 首屏逐键远程读取                       |
| 切换日期          | 读本地 key；无则显示同步中             | 对目标 key 做一次单键 metadata/value 检查（可合并到对账）    | 拉整表、串行 N 天                      |
| 打开编辑框        | 读本地                                 | 不因“编辑前刷新”发请求                                       | 阻塞编辑等待远端                       |
| 编辑并自动保存    | 单事务写文档 + outbox                  | 800ms 合并窗后由 OutboxRunner 处理                           | 每次按键 RMW、POST 超时后盲目重发      |
| 远端单键事件      | 标记 key 失效                          | 拉一次该 key；同批事件合并                                   | 全量 `downloadData()`                  |
| 远端删除事件      | 若本地 clean：应用删除；若 dirty：冲突 | 必要时 `GET metadata` 确认                                   | 直接 DELETE 整键                       |
| 60 秒兜底         | 无                                     | `GET /kv/` 元数据窗口；变化 key 拉值                         | 拉取所有未变 key 的值                  |
| 24 小时审计       | 读本地 documents                       | 分页 `GET /kv/`；新增/变化 key 立即拉值；删除候选才 metadata | 用 `_keys`；频繁全量                   |
| 首次升级 / 旧数据 | 读旧库；写新库快照；禁编辑             | `GET /kv/` 分页 + `GET /kv/:key` 全量只读                    | POST/DELETE/_batchimport；创建 outbox  |
| Outbox 上传       | 读 base/local                          | `GET /kv/:key` + `POST /kv/:key`                             | 每次交互同步等待、无界重试、并发同键写 |
| 断线重连          | 读最后事件游标                         | `get-event-history` + 一次对账                               | 只补历史不做对账                       |
| 健康诊断          | 无                                     | `GET /check`                                                 | 用 `_info` 当心跳；固定轮询            |
| 用户手动刷新      | 维持 UI                                | 只触发一次增量对账（必要时全量）                             | 多个卡片同时全量下载                   |
| 首次认证/换 token | 清/切分区                              | `POST /devices`、`POST /apps/auth/token`                     | 后台自动调用管理端点                   |
| 导入/全量迁移     | 写本地                                 | `_batchimport` 或批量逐键                                    | 导入后不广播却假设其他人会刷新         |

### 5.3 调度时间表

| 任务            | Socket 已连且可见                     | Socket 断开/降级                         | 页面隐藏                   | 触发补充                           |
| --------------- | ------------------------------------- | ---------------------------------------- | -------------------------- | ---------------------------------- |
| 窗口对账        | 60 秒                                 | 15 秒，失败后 15→30→60 秒退避            | 暂停                       | 可见、联网、手动刷新、事件批量溢出 |
| 全量审计        | 启动且距上次 >24h；或窗口溢出无法判定 | 同左，但延后到窗口对账成功               | 暂停                       | 导入、切分区、用户“校验数据”       |
| Outbox          | 本地提交后 800ms 合并触发             | 写入后仍只保留 outbox；恢复/联网重试     | 允许在途完成，不再启动新写 | 可见、联网、手动同步               |
| Socket 历史补拉 | 断线重连时                            | 由 Socket 重连驱动                       | 不主动                     | 重连成功                           |
| 第三方一言      | 按用户设置，默认 300 秒               | 独立指数退避                             | 暂停                       | 可见                               |
| `/check`        | 不运行                                | 启动/恢复/失败证据后 0、5、15、30、60 秒 | 暂停                       | 手动诊断                           |
| SW 更新检查     | 3 秒后一次，之后 1 小时               | 离线跳过                                 | 保持现状                   | 手动检查                           |

**时间抖动**：所有周期任务加 0–10% 随机抖动，防止同一教室多块屏幕在同一秒打服务器。每个可见标签页可以存在本地定时器，但实际网络批次必须通过 task-scoped Web Lock 竞争，只有一个标签页发出请求；锁不跨越整个会话持有。

**首次升级不在周期表内**：只在用户点击“开始升级”后运行，不自动开始；页面隐藏暂停发起新请求；429 等待 reset；关闭页面保留 cursor，下次继续。升级窗口暂停所有周期任务。

### 5.4 健康状态模型

禁止继续用一个 `serverReachable` 布尔值解释全部故障。状态拆分为：

```js
{
  browserOnline: boolean,
  socket: 'connecting' | 'connected' | 'disconnected',
  api: 'unknown' | 'reachable' | 'degraded' | 'unreachable',
  auth: 'unknown' | 'valid' | 'unauthorized' | 'forbidden',
  rateLimit: { limited: boolean, resetAt: number|null, remaining: number|null },
  upgrade: 'not-required' | 'required' | 'running' | 'completed' | 'blocked',
  pending: number,
  conflicts: number,
  lastSuccessAt: number|null,
  lastFailureAt: number|null
}
```

规则：

- 任一 HTTP 成功：`api=reachable`，清除退避；若为业务 2xx，`auth=valid`。
- 401：`auth=unauthorized`，**不改 `api`**；暂停 outbox 与对账，等待用户修 token。
- 403：`auth=forbidden`，不重试写；UI 明确“只读或无权限”。
- 429：`rateLimit.limited`，按 `Retry-After` / `RateLimit.reset` 暂停所有非必要请求。
- 网络错误/超时连续 2 次：`api=degraded`；连续 3 次或 `/check` 失败：`unreachable`。
- Socket connected 且最近 60 秒有 Engine.IO 活动：可作为可达的正向证据，但**不能**证明 token 有效。
- 浏览器 `online` 事件只是提示；`navigator.onLine=false` 才是否定证据。
- UI 默认只显示安静的“待同步 N 项 / 有冲突 / 仅本地”指示，不用全屏离线弹窗打断课堂。
- `upgrade=required|blocked` 不是离线：显示升级向导/只读横幅，不把 `api` 改成 `unreachable`；`upgrade=running` 时暂停业务同步但不影响本地查看。

`/check` 的 `time` 可用于展示服务器时钟偏差；**禁止**用客户端 `Date.now()` 与云端 `updatedAt` 比较来决定是否变化。

### 5.5 请求预算

以默认配置、可见、已配置 token、Socket 正常、无编辑为例：

| 来源                   | 旧方案                         | 新方案                                            |
| ---------------------- | ------------------------------ | ------------------------------------------------- |
| `/kv/_info` 心跳       | 约 122 次/小时，且每次 DB 查询 | 0                                                 |
| 自动轮换 `HEAD /check` | 约 8～14 次/小时               | 0                                                 |
| 后台 `_keys` + 补键    | 约 3～6 轮/小时，随键数分页    | 0                                                 |
| 窗口元数据对账         | 0                              | 60 次/小时（约 2.3 KB/次，约 3.3 MB/天）          |
| 全量审计               | 0                              | 约 1 次/天；1000 键约 10 页，仅变化键拉值         |
| 首次全量升级（一次性） | 0                              | 1000 键约 1,020～1,220 次读；0 写；用户点击后执行 |
| 固定心跳               | 0                              | 0（仅异常恢复时探测）                             |
| **KV 业务请求合计**    | **约 140～155 次/小时**        | **约 60 次/小时 + 每日本地审计**（不含首次升级）  |
| 第三方一言             | 约 12 次/小时                  | 约 12 次/小时（独立预算）                         |

这不是“省流量”方案，而是把请求从**无信息量的心跳/全量扫描**转移到**有信息量的版本窗口**。验收时按实际 `performance` 与网络日志计数，不能只看带宽。

首次全量升级是唯一的例外：它按用户明确的升级动作执行，不计入静置预算。服务端 token 读限流为 1024 次/分（`apps/server/middleware/rateLimiter.js:69-78`），3 并发下 1000 键通常 1～2 分钟完成；实际以 `RateLimit-*` 头为准，429 时降为 2 并发并等待 reset。**升级窗口写并发为 0**，不会把一次性下载变成新的写入风暴。

额外的服务端成本事实：当前服务端 `kvStore.upsert()` 在每次写后还会执行全表 `count()` 更新指标（`apps/server/utils/kvStore.js:88-90`），因此一次无意义 POST 的成本远高于一次元数据 GET。新方案把连续编辑合并为一次写、同值跳过 POST、对超时先 verifying，是对服务端最直接的减负。

### 5.6 后台工作类别与优先级

SyncEngine 内部只有一个可抢占调度器，不按组件建定时器。优先级从高到低：

| 优先级 | 工作                                                   | 抢占规则                                     |
| ------ | ------------------------------------------------------ | -------------------------------------------- |
| P0     | 升级门、token/partition 重新解析、401/配置变化后的停止 | 可中止所有低优先级任务；升级期间禁止业务写入 |
| P1     | 用户本地提交触发的 outbox 上传                         | 不可被对账饿死；同 key 串行                  |
| P2     | 单个远端事件触发的单键读取                             | 与同 key 上传互斥；可合并                    |
| P3     | 周期窗口对账                                           | 可被新 outbox/事件让路                       |
| P4     | 全量审计                                               | 只在可见、非编辑、无冲突时执行；可跨周期续跑 |
| P5     | 第三方一言、非关键展示数据                             | 隐藏/限流时最先暂停                          |

约束：

- 同一时刻最多一个全量审计、两个读请求、一个写请求。
- 升级窗口是唯一例外：读并发最多 3（429 时降为 2），写并发 0；升级优先于所有业务同步。
- 全量审计不与写任务并发执行；若用户开始编辑，立即中止审计并保留游标。
- 所有任务共享 `AbortController` 和 partition 校验；发现分区变化立即作废本轮结果。
- 任务队列不持久化；持久化的是 outbox 与冲突，定时任务在重启后重建。

维护动作语义必须区分，不能再用一个“全量同步”按钮：

| 动作             | 行为                                                   | 限制                                                   |
| ---------------- | ------------------------------------------------------ | ------------------------------------------------------ |
| 检查并修复       | 全量审计 + 冲突列表 + 候选删除复核                     | 不批量写；用户可取消                                   |
| 下载全部云端数据 | 复用升级引擎做一次全量校验/补全；显示进度与断点        | 先备份；不可自动触发；升级门未完成时由向导接管         |
| 上传全部本地独有 | 为选中 key 创建普通 outbox，逐 key RMW；冲突照常弹出   | 禁止直接 `_batchimport` 覆盖已有远端；先预览数量和风险 |
| 批量导入备份     | 仅全新分区/用户确认覆盖时使用 `_batchimport`           | 导入后强制全量审计；不广播的语义必须写进确认框         |
| 导出             | 导出 documents/outbox/conflicts/quarantine，不含 token | 校验 manifest/hash；可在离线恢复                       |

### 5.7 Service Worker 排除规则

当前 `src/sw.js:158-174` 对**所有跨域请求**注册 `NetworkFirst(10s)`，包括官方 KV、Socket 握手、第三方 API。该规则必须改为 allow-list：

1. 删除跨域 catch-all；只对已知静态第三方资源（字体 CDN、静态图片等）按 origin + path allow-list 缓存。
2. 明确不缓存：
   - 任何 `/kv/*`（包括同源部署）；
   - `/check`；
   - `/socket.io/*`；
   - 带 `Authorization`/`x-app-token` 的请求；
   - 非 GET 请求；
   - 响应不是 200 或 `Vary`/`Cache-Control` 不允许的请求。
3. `fetch` 业务请求使用 `cache: 'no-store'` 作为额外防线；但不能替代路由排除，因为 SW 仍可拦截。
4. 新 SW `activate` 清理旧 `external-resources` / API 类缓存，但删除 `src/` 或修改 `sw.js` 必须在实施阶段单独获批。
5. 保留 PWA 的 app shell、JS/CSS/字体/图标/声音缓存；离线打开应用仍可用。
6. 更新策略继续“提示后接管”：`install` 不无条件 `skipWaiting`；有未保存内容时拒绝刷新；旧 SW 可能在用户确认前继续控制页面，因此发版后必须实测缓存已消失。
7. 不用 Service Worker Background Sync 承担关键写入；页面关闭后的可靠性由持久 outbox + 下次启动保证，不由 SW 保证。

---

## 6. 本地数据、文档格式与事务

### 6.1 分区与标识

```js
{
  partitionId: sha256(`${normalizedOrigin}|${deviceNamespace}`),
  originId: 'classworks-cloud' | 'custom:<origin>' | 'local',
  deviceNamespace: '<device uuid or token device.namespace>',
  tokenFingerprint: sha256(token), // 仅内存/调试，不写日志、不进 URL
  role: 'readwrite' | 'readonly'
}
```

规则：

- 本地数据、outbox、冲突、索引均以 `partitionId` 隔离。
- token 只用于请求头和指纹；不以明文进入 IndexedDB、查询键、导出包、Sentry 或 URL。
- 当前设置层仍把 token 存在 localStorage，这是既有事实与既有风险，本轮不静默改动存储位置；清理 URL 传 token、日志与导出泄漏必须先做。
- 切换 token 后先解析 `_token`；分区不变则更新 role，分区变化则暂停同步并进入 namespace 切换流程。
- 旧数据不得因 token 切换直接删除；先导出/提示，再清空目标分区。
- 只读 token 可以读本地和远端，但禁止创建 outbox、禁止 POST/DELETE；已有 outbox 在只读期间冻结。该规则必须同时由 UI 与 `documentRepository.commit()` 执行，不能只靠按钮禁用。

### 6.2 新数据库

建议使用**新数据库名** `ClassworksSyncDB`（version 1），不直接升级旧 `ClassworksDB` 的 version。原因：旧版本回滚时若遇到更高的 IndexedDB version 会直接无法打开；新库让旧版本仍可打开旧库，作为回滚基座。

| Store        | Key                       | 主要字段                                                                                                                         | 用途                                          |
| ------------ | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `namespaces` | `partitionId`             | `originId, namespace, lastTokenFingerprint, lastFullAuditAt, watermark`                                                          | 分区级同步元数据                              |
| `documents`  | `[partitionId, key]`      | `key, value, schema, remoteUpdatedAt, remoteDeletedAt, localOnly, localSeq, syncState, dirtyAt, updatedAt`                       | 当前业务文档（全量升级后远端有的 key 都有值） |
| `outbox`     | `id`（`partitionId:key`） | `partitionId, key, opId, seq, baseUpdatedAt, baseValue, desiredValue, state, attempts, nextAttemptAt, lastError`                 | 待上传/冻结                                   |
| `conflicts`  | `id`（`partitionId:key`） | `partitionId, key, base, local, remote, paths, createdAt, resolvedAt`                                                            | 待用户决策                                    |
| `meta`       | `partitionId:name`        | `upgradeState, upgradeCursor, upgradeTotalRows, upgradeScanStartedAt, upgradeCompletedAt, lastFullAuditAt, 事件去重环, 时钟偏差` | 非业务元数据                                  |

索引：

- `documents`：`by-partition`, `by-sync-state`, `by-updatedAt`。
- `outbox`：`by-partition-state`, `by-nextAttempt`。
- `conflicts`：`by-partition-createdAt`。

**为什么没有 `remoteIndex`**：全量升级后每个远端 key 都有本地 value，`documents.remoteUpdatedAt` 本身就是版本索引；列表对账直接与它比较。删除 `remoteIndex` 同时删除 `remoteEverSeen`、`remoteDirty`、`ensureFresh()` 和冷/热键状态机。

**IndexedDB 索引键不能是布尔值**：`syncState` 是字符串（`clean|dirty|conflict|paused`），`remoteDeletedAt` 是 `0|timestamp`；`localOnly` 只做普通字段存储，不建索引。建库测试必须实际打开 version 1 并断言索引存在，不能只 mock。

`outbox.state` 的完整枚举：

```text
pending            等待调度
uploading          已 claim，结果尚未落地
verifying          POST 结果未知/异常，先核对远端
blocked            确定性写拒绝，需要用户处理
paused-auth        token/权限失效
paused-partition   分区/场景不匹配
```

冲突本身存 `conflicts`，不把 outbox 当作冲突详情；两者可在同一事务中切换。

存储值使用结构化对象，不重复 `JSON.stringify` 后再保存。`baseValue` 只在 dirty 期间保存；成功 ACK 后清除，避免长期双倍占用。

### 6.3 文档格式与归一化

#### 6.3.1 关键修正：数组不能有顶层 `schema`

当前存在对象文档与数组文档两类：

- 对象型：`classworks-data-*` 的 `{ homework, attendance }`、`sentence-info`、`es_<id>` 等。
- 数组型：`classworks-list-main`、`classworks-list-teacher`、`classworks-config-subject`、`es_list`、`notification-list`。

数组无法携带 `schema` 字段。若为了统一而包成 `{ schema, data: [] }`，所有仍读数组的旧客户端都会坏。因此：

- **只有对象型文档**允许顶层 `schema` 与 `_meta`。
- 数组型文档由 `documentNormalizer` 按 key 规则归一化，不强制加字段。
- 数组型文档没有跨设备的条目级 tombstone：删除只能在本地生成“完整数组覆盖”的 outbox。旧客户端的并集合并仍可能把元素加回，这是必须在验收与发布说明中承认的上限。
- 未知 key 默认原样透传；不能因为“没配置 normalizer”就拒绝读取。
- 任何归一化都只做加法，不重命名、不改类型、不删除旧字段。

#### 6.3.2 对象型文档 v2

```json
{
  "schema": 2,
  "homework": {
    "语文": { "content": "练习册 P12", "type": "normal", "tags": ["重点"] }
  },
  "attendance": {
    "absent": ["张三"],
    "late": [],
    "exclude": []
  },
  "_meta": {
    "tombstones": [
      {
        "path": "/homework/custom-3f2a",
        "deletedAt": "2026-11-08T01:23:45.000Z",
        "opId": "op-..."
      }
    ]
  }
}
```

- `path` 使用 RFC 6901 JSON Pointer，避免科目名含点号时歧义。
- 删除条目时保留 tombstone；读取投影时过滤已删除路径。
- `CURRENT_SCHEMA=2`；缺失视为 v1；normalizer 只实现 v1/current 两版分支。
- `schema` 必须是非零整数；`schema > CURRENT`、字符串/NaN/null 或形状无法识别：`SCHEMA_UNSUPPORTED`，冻结该 key，不写云端。
- `_meta` 是保留字段，业务组件不得渲染；若旧客户端丢弃它，下一次新客户端写入时按本地已知 tombstone 补回（跨设备丢失无法完全避免）。
- tombstone 保留上限：每个文档最多 200 条、90 天；清理前必须执行一次冲突检查。不能把“清理”当成无风险操作。

#### 6.3.3 key 级 normalizer

| key 模式                    | 归一化      | 空值语义                                | 特殊处理                    |
| --------------------------- | ----------- | --------------------------------------- | --------------------------- |
| `classworks-data-YYYYMMDD`  | board v1/v2 | 缺失 → 默认空板，但不得立即写回         | 对象、科目、考勤数组        |
| `classworks-list-*`         | 数组        | `null`/`{}` → 缺省/空列表               | 保留元素未知字段            |
| `classworks-config-subject` | 数组        | 缺失 → 默认科目，但先在 UI 标记“未同步” | 不写云端直到确认缺失        |
| `notification-list`         | 数组        | 旧后端空对象 `{}` 归一为 `[]`           | 删除通知用数组过滤          |
| `es_list` / `es_<id>`       | 数组 / 对象 | 缺失 → 无考试                           | 详情本地读取，按需单键失效  |
| `sentence-info`             | 对象        | 缺失 → 默认一言配置                     | 第三方失败不覆盖            |
| 未知 key                    | 原样        | 原样                                    | 保留全部字段，不猜测 schema |

#### 6.3.4 比较与哈希

- `computeDataHash` 的 DJB2 只用于展示的旧代码不得用于正确性判断（碰撞不可证伪）。
- 同值短路使用**归一化后的深比较**，对对象键顺序不敏感；数组顺序视为值的一部分。
- 深比较只用于本地同值与 ACK 核对，不作为跨端版本号。

### 6.4 本地事务

一次用户保存（任何 key）：

```js
async function commitLocal(partitionId, key, nextValue, opId, editBase = null) {
  const normalized = normalizeDocument(key, nextValue) // 事务外完成
  const tx = db.transaction(['documents', 'outbox', 'conflicts'], 'readwrite')
  const existingConflict = await tx.objectStore('conflicts').get(`${partitionId}:${key}`)
  if (existingConflict && !existingConflict.resolvedAt) {
    throw new Error('CONFLICT_UNRESOLVED') // 冲突冻结期间禁止静默改写本地
  }
  const doc = await tx.objectStore('documents').get([partitionId, key])
  const existingOutbox = await tx.objectStore('outbox').get(`${partitionId}:${key}`)

  const seq = (doc?.localSeq ?? 0) + 1
  // editBase 优先：用户在远端更新前打开的草稿不能被“当前 doc”冒充成新基线。
  // clean 且已确认远端时，当前 value 就是远端值；从未确认过远端时 base 必须为空。
  const baseValue =
    existingOutbox?.baseValue ?? editBase?.baseValue ?? (doc?.remoteUpdatedAt ? doc.value : null)
  const baseUpdatedAt =
    existingOutbox?.baseUpdatedAt ?? editBase?.baseUpdatedAt ?? doc?.remoteUpdatedAt ?? null

  await tx.objectStore('documents').put({
    ...doc,
    partitionId,
    key,
    value: normalized.value,
    schema: normalized.schema,
    localSeq: seq,
    dirty: true,
    syncState: 'dirty',
    dirtyAt: Date.now(),
    updatedAt: Date.now(),
  })

  // 同一 key 合并：保留第一次 dirty 时的 base；desiredValue 永远取最新
  await tx.objectStore('outbox').put({
    id: `${partitionId}:${key}`,
    partitionId,
    key,
    // opId 只标识“这一版 desired”；新编辑就换新 opId，
    // 重试同一版才复用。不能把旧 opId 沿用到已经改变的内容上。
    opId,
    seq,
    baseUpdatedAt,
    baseValue,
    desiredValue: normalized.value,
    state: 'pending',
    // 关键：新编辑不得清零退避状态，否则持续打字会让网络故障风暴重现。
    attempts: existingOutbox?.attempts ?? 0,
    nextAttemptAt: existingOutbox?.nextAttemptAt ?? 0,
    lastError: existingOutbox?.lastError ?? null,
    updatedAt: Date.now(),
  })

  await tx.done
  notifyProjection(partitionId, key) // 事务完成后才更新 UI
}
```

约束：

- normalize、深拷贝、`structuredClone` 等操作必须在事务**之前**完成；IDB 事务会在回到事件循环时自动失活。
- 不能在事务里 `await` 非 IDB Promise（网络、设置、token、setTimeout）。
- 若本地写失败（QuotaExceeded/InvalidState），不向 UI 报成功；保留上一次已提交值并显示明确错误。
- `opId` 使用 crypto.randomUUID（已有 uuid 依赖可用于旧浏览器兜底），用于日志和未来 v2 幂等；**v1 不把自定义头塞进每个请求**，避免额外预检。新编辑更换 opId，重试同一版保持 opId。
- 传输失败后的 `attempts`/`nextAttemptAt` 必须持久保留；新编辑只更新 desired/seq，不清零退避。网络恢复、手动同步、成功 ACK 才重置。
- 同一标签页内串行提交；跨标签页由 IDB 事务串行化。UI 层应对同一 key 的编辑使用 2 秒 debounce，防止语义上无意义的高频整文档写入。

### 6.5 未提交草稿与编辑基线

2 秒 debounce 不代表这 2 秒内没有用户在编辑。只在 `commitLocal()` 时才读取“当前远端版本”会把编辑期间到达的远端变化误当作本地修改的基线，造成静默覆盖。

设计：

1. 打开作业编辑、考勤编辑、名单编辑等交互时，调用 `beginEdit(partitionId, key)`：
   - 返回当前本地投影、`baseValue`、`baseUpdatedAt`、`baseSeq`；
   - 记录一个短生命周期 edit session（内存即可，页面关闭可丢）。
2. 编辑期间：
   - 远端事件/对账可以更新 `documents` 和远端索引，但**不得覆盖 edit session 中的草稿**；
   - 标记 `remoteChangedDuringEdit=true`，必要时在 UI 显示“云端有新版本，保存时将校验”；
   - 保持编辑框内容与光标不被打断。
3. 保存时：
   - `commitLocal()` 使用 edit session 的 base，而不是“刚被远端更新后的当前值”；
   - 若 `remoteUpdatedAt` 与 base 不同，按三方差异合并；
   - 无法安全合并 → 冲突模态，不产生“已覆盖”的 POST。
4. 一次 edit session 只允许一个 key；同一 key 的多入口同时编辑必须串行或拒绝第二个。
5. 不编辑时不需要 edit session；自动保存/快速卡片操作在第一次修改时创建并立即提交。
6. edit session 的 base 只存在内存，不写 localStorage；页面刷新后没有草稿，不应声称恢复未提交文字。**可靠性承诺只覆盖已经 commit 到本地事务的编辑**，不承诺崩溃恢复最后 0～2 秒的按键。
7. 有未提交草稿时注册 `beforeunload` / SW 更新门禁，提示用户先保存；关闭编辑框且用户放弃修改时丢弃 edit session，不创建 outbox。

这要求 UI 不再把“权威 store 对象”直接当草稿原地修改。`index.vue` 的 `state.boardData` 应视为投影/草稿的组合层，实际持久化对象由 repository 管理；这是 P5 首页迁移最容易出错的地方，必须有专门测试。

### 6.6 读取与错误返回约定

旧 provider 用 `{success:false}`、`undefined`、`NOT_FOUND` 混在一起，曾导致“网络故障被当成键不存在”。新代码必须使用可区分的结果类型：

```js
// 本地读取
{ kind: 'found', value }
{ kind: 'missing' }                 // 只有确认不存在才允许套默认值
{ kind: 'unavailable', error }      // DB 打开失败/损坏/被阻塞

// 命令（commit/import/clear）
resolve({ seq, key })               // 本地事务成功
throw DataError(code)              // LOCAL_QUOTA / LOCAL_UNAVAILABLE / CONFLICT_UNRESOLVED / SCHEMA_UNSUPPORTED / UPGRADE_REQUIRED

// HTTP
throw HttpError(kind, status, ...)  // 网络/认证/限流/HTTP
```

规则：

- UI 只在 `kind === 'missing'` 时使用默认配置；`unavailable` 必须保留旧值并显示错误。
- SyncEngine 不把 HTTP 错误抛给普通页面；它变成待同步状态/冲突，页面最多显示安静指示。
- 不允许再用“`undefined`/`null`/false”三者推测缺失。
- 组件不得捕获所有异常后显示“无数据”。

### 6.7 UI 投影

- `documentRepository` 维护按 `partitionId + key` 的订阅表；变更只通知对应 key 的订阅者。
- Pinia 的 `documents` store 只保存 `shallowRef` / 投影缓存，不重新发请求。
- `index.vue` 不再由 `downloadData()` 整体替换 `state.boardData`；改为对 board key 的投影做**语义合并**：保留当前打开的编辑草稿、只替换未编辑字段。
- 预览、历史高亮等展示逻辑只消费变化集合，不自己触发拉取。
- `dataReady` 改为 `localReady`；远端是否新鲜由 `syncStatus` 独立表达。
- 启动时应用的默认配置只是“展示默认值”，不得仅因套用默认值就写 outbox；只有用户真实修改或远端确认缺失后才入队，避免把默认配置覆盖到云端。
- SW 更新门的 `hasUnsavedWork()` 只应检查“当前编辑框有未提交草稿/上传中的用户动作”；已写入本地并进入 outbox 的内容是安全持久化，不应让更新被永久阻断。远端待同步数量由同步状态展示，不属于“未保存内容”。
- 删除 `OfflineIndicator.vue:46-85` 的 10 秒队列轮询和 `SyncSettingsCard.vue:253` 的 5 秒状态轮询；状态由 store 订阅推送，页面打开时只读一次。
- 自动出勤规则（`useAutoAttendance.js:18-96`）当前在每次数据加载后直接修改 `boardData`，并且可能被后续保存一并写入。`attendance.autoRules` 是每台设备自己的 localStorage 设置；若各设备按各自规则自动写回同一份云端 attendance，会形成策略互相覆盖。
  - 本方案把它定义为**只读派生 overlay**：规则输出只影响当前设备的展示，不创建 outbox、不写云端；
  - 用户明确点击/编辑考勤产生的变更才是普通用户 commit，走同一 outbox 与冲突流程；
  - overlay 必须在投影层计算，不能原地修改权威 `documents.value`；
  - 若未来产品要求“自动出勤规则跨设备共享并自动写回”，必须把规则本身纳入共享文档并重新设计冲突，不并入本次网络重写。

---

## 7. 同步内核算法

### 7.1 单键状态机

```text
clean
  └─ local commit → dirty
dirty
  ├─ outbox runner claim → uploading
  └─ remote change arrives → conflict-check
uploading
  ├─ ACK + no newer seq → clean
  ├─ ACK + newer seq → dirty
  ├─ timeout/unknown outcome → verifying
  ├─ remote changed / base mismatch → conflict
  └─ auth/rate/network failure → dirty(paused)
verifying
  ├─ GET value equals desired → clean
  ├─ GET value differs and base still matches → dirty (retry later)
  └─ remote differs from base → conflict
conflict
  ├─ 沿用云端 → clean
  ├─ 沿用本地 → uploading(overwrite intent)
  └─ 合并预览 → 二次确认 → uploading
```

`clean` 不等于“云端此刻一定相同”：它只表示本客户端没有本地待上行改动，且最后一次成功对账记录的 `remoteUpdatedAt` 已写入。

升级门未完成时不存在可写状态：repository 对所有 key 抛 `UPGRADE_REQUIRED`，不产生 dirty/outbox；只有 `upgradeCompletedAt` 写入后才允许 `clean → dirty`。

### 7.2 Outbox 规则

1. **按 key 合并**：同一 key 多次编辑只保留最新 `desiredValue`，`baseValue` 保持第一次进入 dirty 时的远端快照；`seq` 增加、`opId` 更换；不能跨 key 合并。退避状态不得因新编辑清零。
2. **飞行中保护**：worker 发送前记录 `{seq, opId}`；ACK 只能删除当前 outbox 且 `seq` 未变化，否则保留新值等待下一轮。
   - **崩溃恢复**：启动时发现 `state='uploading'`（没有存活 worker）一律转为 `verifying`，先 GET 比较远端；不得直接重新 POST，也不得永久卡在 uploading。
3. **同 key 串行**：任何时刻一个 key 最多一个上传；全局上传并发度为 1（默认），避免 RMW GET 和 POST 与其他写交错。
4. **传输层不重试**：POST 超时意味着“结果未知”，不能直接重发。先 `GET /kv/:key`：
   - 值等于 `desiredValue` → 视为已成功，清理；
   - `baseValue` 非空且远端值深比较等于 base → 可重试（即使 `updatedAt` 因旧客户端重复写而变了）；
   - `baseValue` 为空（首次创建）且远端 404 → 可重试；
   - `baseValue` 非空但远端 404 → 对方删除 vs 本地修改，冲突；
   - 其余情况（远端出现第三方值）→ 冲突。
     版本时间只用于判断“可能变了、要不要拉 value”，不能代替值比较。
5. **读失败不写**：RMW 的 GET 返回 401/403/5xx/超时一律 fail-closed，不得把空对象当成远端值。
6. **同值短路**：GET 到远端与 desired 深比较相等 → 不 POST，直接 ACK。
7. **旧 outbox 不上传**：分区/token 不匹配时状态为 `paused-partition`，只能由用户确认后导出/迁移。
8. **确定性写拒绝**：400/413/422 等非瞬时拒绝进入 `blocked`，不自动重试；本地内容保留，诊断页显示错误并允许导出。401/403 进入 `paused-auth`，token/权限修复后恢复。
9. **2xx 但响应缺少合法 `updatedAt`**：不能当成功；转入 `verifying`，先 GET 远端核对。

### 7.3 上传算法

```text
loop:
  item = next outbox by nextAttemptAt
  if no item: wait for event
  if hidden/low priority and item not user-critical:
     defer until visible (but never delete)
  if rate limited: wait reset+jitter
  if auth invalid: pause all uploads

  remote = GET /kv/:key              // 404 也要保留为明确的 missing
  if deepEqual(remote, desired): ACK
  if baseValue == null and remote is missing:
     POST create with desired
  else if deepEqual(remote, baseValue):
     POST /kv/:key with desired      // 远端值仍等于基线；updatedAt 变化不影响语义
  else:
     conflict(item, remote)         // 远端删除或出现第三方值

  if 2xx:
     record ack updatedAt/opId
     ACK if seq unchanged
  if timeout / network after send:
     verifying (see 7.2 #4)
  if 4xx except 408/429:
     pause / conflict, never blind retry
  if 5xx/429:
     bounded exponential backoff with jitter
```

`baseUpdatedAt` 用于事件/清单判断“这个 key 可能有新版本”、展示与事件回显，不用于跳过 RMW，也**不能**当成服务端 CAS。即使 `updatedAt` 未变，真正写前也要 GET 一次，因为旧客户端可能刚刚写入而事件尚未到达。真正的并发窗口仍由服务端 LWW 决定（见 §8）。

### 7.4 首次升级与元数据对账

#### 升级门（首次启动的阻塞判定）

服务端没有“数据库版本”字段，也没有可靠的远端 schema 标记。所谓“旧版云端”只能由**本地升级门**判断，UI 不得声称读取了服务端版本号。不要用“某个文档没有 `schema`”判断旧版：数组文档本来就没有 `schema`，旧客户端也会抹掉未知字段。若未来自有后端，可在 v2 增加 `GET /v2/meta` 返回 `schemaVersion`；v1 不伪造远端版本字段。

| 条件                                                  | 判定           | 行为                                    |
| ----------------------------------------------------- | -------------- | --------------------------------------- |
| `storage.mode !== 'synced'`                           | 无需升级       | 不显示向导                              |
| 无 token / 401                                        | 认证阻塞       | 先完成认证；不显示升级向导              |
| 离线且拿不到 `total_rows`                             | 网络阻塞       | 显示“需要联网完成升级”；本地只读        |
| 远端 `total_rows === 0`                               | 新分区         | 静默建立空基线，写 `upgradeCompletedAt` |
| 远端 `total_rows > 0` 且本分区无 `upgradeCompletedAt` | 旧数据首次升级 | 弹出阻塞向导，直到完成                  |

判定只读一次 `GET /kv/?sortBy=key&sortDir=asc&limit=1&skip=0` 拿 `total_rows`；不枚举 `_keys`，不下载 value。若用户选择“稍后”，应用进入**本地只读模式**：可以查看本地快照，不能编辑、不能创建 outbox、不能上传；每次启动/刷新/切换分区/尝试写入都会重新弹出向导，不提供“永久不再提示”。

向导状态机：

```text
checking
├─ new-user        → seeding → ready
├─ blocked-auth    → 认证完成后回到 checking
├─ blocked-network → 联网后回到 checking
└─ wizard-required
   ├─ postponed → read-only（仅本会话；下次启动/写入时回向导）
   ├─ running   → verifying → completed → ready
   └─ failed    → 保留断点，可重试
```

产品取舍：当前保留“稍后只读”，避免老师在课堂上看不到本地课表；如果产品要求完全阻断，只需把 `postponed` 改为不可进入主界面，升级状态机不变。

`meta.upgradeState` 只持久化 `required|running|verifying|completed|failed|blocked`；`postponed` 是会话内 UI 状态，不写库，否则会变成“永久不再提示”的后门。

#### 向导交互与职责

| 步骤 | 用户看到                                                         | 系统动作                                                           |
| ---- | ---------------------------------------------------------------- | ------------------------------------------------------------------ |
| 说明 | 云端有 N 份数据；将建立本机完整副本；预计时间/流量；可先导出备份 | 预检 token、`/check`、`total_rows`、`navigator.storage.estimate()` |
| 下载 | 进度条、已处理/总数、阶段、预计剩余；可“稍后”                    | 全量分页清单 + 逐 key 取值；3 并发；断点持久化                     |
| 校验 | “正在核对完整性”                                                 | 数量、抽样深比较、delta 追平；不通过不得完成                       |
| 完成 | 一次性摘要：导入 N 份、本地独有 M 份、待同步 K 项                | 写 `upgradeCompletedAt`，启动 Socket 与 SyncEngine                 |

- 下载中可暂停；暂停/稍后保留 cursor，不计为失败，恢复后从断点继续。
- `total_rows > 5000` 时显示更醒目的耗时/流量提示，建议在非课堂时间升级；仍执行全量，不退化为分层水合。
- 向导弹出是自动的，但下载必须由用户点击“开始升级”才启动；不自动消耗流量，也不在后台偷偷开始。
- 进度上限 99%，只有完成校验才显示 100%；`total_rows` 在扫描中增长时不能倒扣进度，也不能提前宣布完成。
- 再次打开时读取 cursor，显示“已完成 43%，继续升级”，不从头开始；最多重取一页，不出现缺口。
- 向导不可用 ESC、遮罩点击或“以后再说”永久关闭；“稍后”只影响当前会话，不写 localStorage，刷新/下次启动必重现。
- 预计流量按 `total_rows × 8–12 KB` 估算并明确标注“估算”；服务端列表没有 size 字段，不能假装精确。空间不足时在下载前阻止并提示导出/清理；`storage.estimate()` 不可用时只警告，不阻止。
- 升级期间禁止编辑、拖拽、删除、批量导入、自动出勤规则和任何 outbox 上传；只允许查看、导出、认证和重试。
- `UpgradeWizard.vue` 只调用 `upgradeService`；不直接 `fetch`，不直接写 IDB。
- 第二个标签页发现同一 partition 正在升级时，只显示“另一个标签页正在升级”，不并行下载；持锁标签页关闭后，可从断点接管。
- 升级期间抑制冲突、限流等非关键模态；认证失效和配额不足可以打断向导。

文案原则：只陈述可验证事实，不吓唬也不假装瞬时完成。示例：

> 检测到云端已有 1,284 份数据。新版需要先在本机建立完整副本，预计 2 分钟、约 12 MB。升级期间可以查看，但不能编辑；完成后会自动恢复。你也可以先导出备份，或稍后只读查看。

不要写“正在升级数据库，请勿关闭”这类无法兑现的绝对承诺；要写“关闭后下次可以继续”。

#### 全量升级算法

```text
1. 取得 `classworks:upgrade:<partitionId>` 独占 Web Lock。
2. 预检：SessionService 解析 token/partition；`GET /check` 取服务器时间；
   `GET /kv/?limit=1` 取 total_rows；`navigator.storage.estimate()` 估算空间；
   total_rows=0 则直接写完成标记。
3. 旧库导入（若未完成）：按批把 ClassworksDB 文档写入新库；
   旧 offline-queue 标 dirty；每批 checkpoint。
4. 清单分页：GET /kv/?sortBy=key&sortDir=asc&limit=100&skip=cursor。
5. 对每页每个 key：GET /kv/:key（并发 3）；仅当本地无文档或状态为 clean 时写 documents：
   - remoteUpdatedAt = 该 key 在清单中的 metadata.updatedAt；
   - remoteDeletedAt = 0；localOnly = false；syncState = 'clean'。
   - 本地 dirty/conflict 不覆盖；保留本地与 outbox，升级后 RMW/冲突处理。
   5a. GET 404：不写 value；本地 clean → 标 remoteDeletedAt 并清空 remoteUpdatedAt；
       本地 dirty → 保留并留待冲突；本地没有 → 跳过。404 不计入完成数量。
   5b. GET 401/403/429/5xx：按错误分类暂停或退避；不得把失败当成空值，也不得推进 cursor。
6. 每完成一页/每 20 个 key 写一次 upgradeCursor；崩溃后从 cursor 续跑，
   最多重复一页/20 个 key，写入按 [partitionId,key] 幂等，不得出现缺口。
7. 校验：本地 remoteUpdatedAt != null 的 key 数 == total_rows（扣除扫描中 404 的 key）；
   抽样 5 个 key 重新 GET 深比较；不一致则重拉该 key。
8. delta 追平：GET /kv/?sortBy=updatedAt&sortDir=desc&limit=200，
   对 metadata.updatedAt > upgradeScanStartedAt 或 != 本地 remoteUpdatedAt 的 key 重新 GET；
   最多两轮，避免无限追尾。
9. 写 upgradeCompletedAt，释放锁；连接 Socket，执行一次窗口对账，再启动 outbox。
```

说明：

- 全量升级不按“本地是否已有同值”跳过；只有断点已完成的 key 跳过。旧库没有可靠的 `remoteUpdatedAt`，用本地值猜测会漏拉或写错版本时间。
- 清单里的 `metadata.updatedAt` 是唯一可用的版本时间；`GET /kv/:key` 只返回 value，不返回版本。若 value 在清单读取后又被写，delta 追平会以更新的 `updatedAt` 重新拉取。
- 不使用 `_batchimport`、不调用 `DELETE`、不产生 POST；升级只读。
- `upgradeCursor` 必须与已落盘文档在同一事务提交，且只能指向“已确认写入”的最后一个 key；不能先推进 cursor 再写文档，否则崩溃会留下永久缺口。IDB 写入按 20 个 key 一批事务提交，不为每个 key 开事务。
- `upgradeCursor` 必须与 `upgradeTotalRows`、`upgradeScanStartedAt` 一起保存；只保存页码不够，因为分页期间可能有并发增删。
- 清单按 key 稳定排序；重复 key 跳过；缺失 key 靠 delta 和后续全量审计补齐，不能靠 `skip` 的“刚好对齐”假设。
- 若 `total_rows` 在扫描中显著变化（例如超过 10% 且绝对数 >20），不中断已完成的 key，但完成前必须多做一轮 delta；仍不稳定则完成升级并交给常规对账，不能无限重扫。
- delta 窗口取 200；若窗口最小 `updatedAt` 仍大于 `upgradeScanStartedAt` 且 `total_rows > 200`，扩到 1000 或再做一轮清单分页，不能把“只看了 200 条”当成追平。

#### 与旧本地库合并

旧库导入不是“备份恢复”，而是升级输入。规则必须固定，否则全量下载会覆盖本地未上传内容：

| 本地状态                             | 远端有                          | 远端无                        | 处理                   |
| ------------------------------------ | ------------------------------- | ----------------------------- | ---------------------- |
| clean（不在旧 offline-queue）        | 远端覆盖本地                    | 标 `localOnly=true`，保留本地 | 旧值写入升级备份导出包 |
| dirty（旧 offline-queue/明确待上传） | 不覆盖；保留 outbox，升级后 RMW | 保留 outbox，升级后创建       | base 为空，冲突按 §8   |
| conflict/quarantine                  | 不覆盖                          | 保留                          | 升级后人工处理         |

- 远端覆盖 clean 本地前，若旧值与远端不同，把旧值写入 `upgrade-backup` 导出包；相同值不重复备份。向导完成页提供下载，不需要用户提前操作。
- 升级期间不产生任何新 outbox；旧 offline-queue 的 outbox 是升级前既有状态，保持冻结。
- `localOnly=true` 的本地独有键不自动上传；完成页显示数量，用户可在设置页逐项或批量确认上传。
- 旧库导入失败/无法解析的 key 进 `quarantine`，不阻塞升级，但完成页必须显示“有 M 份未能解析”。

#### 一致性边界

- 官方 KV 没有跨 key 快照，分页 + 逐 key GET 不是原子快照。升级期间其他设备仍可能写入。
- 处理方式：记录 `upgradeScanStartedAt`；完成后做 delta 追平；仍追不平则完成升级并交给常规 Socket + 60 秒对账收敛。不能为了“绝对快照”无限重扫。
- 升级期间本机不写云端；其他设备写入由 delta 追平。极端情况下，某 key 在 delta 后又被改，常规对账会在 60 秒内发现。
- `upgradeCompletedAt` 只表示“本机已建立完整副本”，不表示云端被冻结。
- 扫描中恰好被其他设备删除、且本地从未在清单中见过的 key，会被保守标为 `localOnly=true`，不会自动删除；下次全量审计或人工在诊断页处理。这是“宁可不删”的取舍。

#### 请求量与限流

- 1000 键：约 1 次预检 + 10 次清单 + 1000 次取值 + 5 次抽样 + 1～2 次 delta ≈ 1,020～1,220 次读，0 次写。
- 服务端 token 读限流为 1024 次/分（`apps/server/middleware/rateLimiter.js:69-78`），3 并发下 1000 键通常 1～2 分钟；以实际 `RateLimit-*` 为准。
- 429：读取 reset，暂停全部新请求，降为 2 并发；恢复后不一次性冲击。
- 5xx/超时：单 key 最多 3 次有界退避；仍失败则保留 cursor，向导显示“继续”。
- 页面隐藏：停止发起新请求，等待可见后继续；已发出的请求允许完成。
- 升级期间读并发上限 3（限流时 2），写并发 0；这是对 §5.6“常规读 2 写 1”的唯一例外。

#### 完成判定

只有同时满足才写 `upgradeCompletedAt`：

1. `upgradeCursor` 已走完全部页；
2. 本地 `remoteUpdatedAt != null` 的 key 数与**最后一页响应的 `total_rows`** 一致（扣除扫描中确认 404 的 key，且 404 数与清单重复 key 已记录）；不能拿第一次预检的数字做绝对断言；
3. 抽样深比较通过；
4. delta 追平已执行至少一轮；
5. 没有处于 `quarantine` 的旧库解析错误阻塞（可带警告完成）。

任一项失败：保持 `wizard-required/failed`，保留 cursor 与已下载文档，不启动上传；下次从断点继续。

#### 基线之后的定期审计

升级完成后不再有“冷键”，定期审计按**完整副本**语义执行：

- 启动时距上次审计 >24 小时，或窗口溢出：
  - `GET /kv/?sortBy=key&sortDir=asc&limit=100&skip=0`，逐页读取；
  - 对每个 item：本地无文档，或 `doc.remoteUpdatedAt !== metadata.updatedAt` → 立即 `GET /kv/:key`；`syncState` 为 clean 才应用，dirty/conflict 只记录 remote 供冲突处理；
  - 本地有、远端无：`localOnly=true` 或 `remoteUpdatedAt=null` → 保留；否则先 `GET /kv/:key/metadata` 复核，404 才标记远端删除；
  - 扫描中出现重复 key、`total_rows` 前后差异过大、页数异常：不应用删除，安排下一轮。
- 新 key 也立即拉值，不进入“只索引、稍后水合”的中间态；这是全量副本的必然成本，用分页/并发/限速控制，不用冷热分支控制。
- `lastFullAuditAt` 只有全部页面读完、候选删除复核完成才推进。
- 旧客户端的全量同步 / `_batchimport` 会刷新大量 `updatedAt` 且不广播；新客户端检测到窗口溢出时直接扩窗/全量，不能依赖 Socket 事件补齐。
- 远端结果只能通过 `applyRemote()` 写 `documents`，不得产生 outbox；否则 Socket 回显会形成“远端应用 → 自动保存 → 再上传”的回路。
- 版本回滚后再升级：`upgradeCompletedAt` 可以保留，但必须强制一次全量审计，不能假设旧版本期间云端没有变化。

#### 窗口对账

- `GET /kv/?sortBy=updatedAt&sortDir=desc&limit=15`。
- 对每个 item：本地无文档，或 `remoteUpdatedAt !== metadata.updatedAt` → `GET /kv/:key`；`syncState` 为 clean 才应用，dirty/conflict 只记录 remote。
- 一次窗口变化超过 20 个 key：转为一次全量审计；不做 20+ 次逐键 GET 阻塞 UI。
- 不比较本地时钟；只比较服务端返回的 `updatedAt`。
- 15 是保底窗口，不代表全局只有 15 个 key。

**所有远端应用都必须先过 `syncState` 闸门**：`applyRemote()` 遇到 dirty/conflict 不得覆盖本地值，也不得清除 outbox；它只能把 remote 写入冲突取证，等待用户决议或 outbox RMW。这是全量升级删除 `remoteDirty` 后仍能保证不静默覆盖的关键。

#### K 溢出保护

状态保存 `lastWindowMaxUpdatedAt`。

1. 若 `total_rows > K` 且当前窗口最小 `updatedAt > lastWindowMaxUpdatedAt`，说明可能在两轮之间发生了 >K 个写入，窗口没有覆盖到已知边界。
2. 扩窗重拉：15 → 50 → 200 → 1000。
3. 仍不能覆盖或请求失败：不应用删除，只做只增对账，并安排全量审计。
4. 成功处理后才推进 `lastWindowMaxUpdatedAt`。
5. 所有参数固定，防止两轮集合不可比；不使用 ETag/304 作为正确性基础。

#### 删除与失败关闭

- 窗口只能发现“存在但更新”的 key，**无法发现整键消失**；删除依赖 Socket 删除事件和低频全量审计。
- 全量审计中本地有、远端无的候选 key，先 `GET /kv/:key/metadata`：
  - 404 且 clean、`localOnly=false`、`remoteUpdatedAt != null` → 标记 `remoteDeletedAt`，并把 `remoteUpdatedAt` 置空；
  - 404 且 `localOnly=true` 或 `remoteUpdatedAt=null` → 保留本地，不删除，也不自动上传；
  - 404 且本地 dirty/conflict → 进入冲突，不直接删除本地未上传内容；
  - 200 → 说明清单受到并发分页/读取时机影响，恢复（重新拉值）；
  - 网络错误 → 不删除，保留本地并记录审计失败。
- 全量扫描出现重复 key、`total_rows` 前后不一致、页数异常时，不应用任何删除，安排下一轮。
- 对象文档内删除走 tombstone，不调用 `DELETE /kv/:key`；数组文档只做整数组覆盖。

### 7.5 实时桥

`realtimeBridge` 只做：

1. 连接并 `join-token`；重连后重新 join。
2. 监听 `kv-key-changed`，校验 key、action、updatedAt 形状。
3. 将事件放入按 key 合并的 `Map<key, event>`；50ms 刷新批次。
4. 批次 ≤8 个 key：单键拉取，并发 2。
5. 批次 >8 个 key，或出现 `action=batch`：放弃逐键拉取，执行一次窗口对账。
6. 处理删除：先用 `GET /kv/:key/metadata` 确认（删除事件便宜、但丢失一次重建事件就会误删）：
   - 404 + clean → 本地标记远端删除；
   - 404 + dirty → 冲突；
   - 200 → 说明同批内已重建或事件顺序异常，按 upsert 拉当前值；
   - 网络失败 → 不删除，留待对账。
7. 重连：
   - 断开 <2 分钟：请求 `get-event-history` 的 `limit=1000, offset=0`（服务端最多保留 1000 条）；**不能请求“最近 100 条”**，该接口没有 `since`/总数，默认返回最旧一段；
   - 用本地已处理的 `eventId` 环过滤；如果最后一个已处理 ID 不在响应中，视为历史已截断，直接转窗口 + 全量审计；
   - 断开 ≥2 分钟或未知：跳过历史，窗口对账并在 5 分钟内安排一次全量审计，避免整键删除延迟到 24 小时；
   - 历史中的事件按数组顺序处理，按 `eventId` 去重；历史不是权威，处理完仍必须对账。
8. 自回显：
   - POST 2xx 记录 `{key, updatedAt}`；
   - 收到同 key、同 `updatedAt` 的事件先视为本端 ACK 回显，不拉取；
   - 若事件到达时该 key 正在上传，先记录待检查，POST ACK 后核对 updatedAt；
   - 不通过“时间窗口内全部忽略”来去重，避免漏掉真实远端写。
9. 发送者 UUID：官方广播 payload 的 `senderId` 固定为 `'realtime'`，没有真实设备 UUID；新代码不得把 `'realtime'` 当设备 ID。判断自身写入只能依赖 ACK 的 updatedAt/opId 语义。

### 7.6 跨标签与生命周期

- 不采用“一个标签页终身 leader”。每个实际网络批次用 `navigator.locks.request('classworks-sync:' + partitionId, { ifAvailable: true })` 取得 **task-scoped lock**；拿不到锁就直接跳过，不排队堆积。
- 锁只覆盖一次窗口对账、一次 outbox 批次或一次历史补拉；批次结束立即释放。这样 leader 页面隐藏/崩溃不会把同步能力钉死。
- 升级使用单独的**长锁** `classworks:upgrade:<partitionId>`（exclusive）：只能有一个标签页执行全量下载；其他标签页显示等待，不并行请求。持锁页关闭后锁释放，等待页从 cursor 接管。
- 升级期间不运行常规 task-scoped 同步批次；`upgradeCompletedAt` 写入后才恢复窗口对账与 outbox。
- 各标签页可以各自运行轻量定时器，但只有取得锁的标签页发请求；锁内的结果写 IDB 后通过广播通知其他标签页刷新投影。
- UI 的本地 commit 不依赖锁：任何标签页都能落本地；outbox 可被任意取得锁的可见标签页处理。
- 收到 `local-commit` / 定时唤醒后，各可见标签页尝试取得写锁；赢家立即运行一次 outbox，其他页只更新本地投影，不重复发请求。
- 通过 `BroadcastChannel`（不可用时退化到 `storage` 事件）广播：
  - `{type:'local-commit', partitionId, key, seq}`
  - `{type:'remote-invalidated', partitionId, key, updatedAt}`
  - `{type:'sync-status', partitionId, status}`
  - `{type:'upgrade-progress', partitionId, state, processed, total}`（仅进度，不传文档）
- 不通过 BroadcastChannel 传完整文档；接收方从 IDB 重新读取，避免大对象复制和竞态。
- 页面隐藏时停止创建新的周期任务并 abort 低优先级读；已发出的 POST 不强行取消（结果未知比取消更危险），只停止后续任务。
- `document.visibilityState === 'hidden'`：停止周期任务和新的上传；`visible` 时立即尝试一次增量对账，并让 outbox 继续。
- Web Locks 不可用时：使用 IDB 租约表 + 随机 jitter + fencing token；任务结束后释放，不以“没有锁”作为正常降级。

### 7.7 配置变化

- 修改 origin/token：立即 abort 当前同步，清理内存缓存，重新解析 session。升级中也必须 abort；cursor 只在同一 partition 内复用，分区变化则重新走向导。
- 同一 partition：保留 outbox，更新 role；只读时暂停写。
- 不同 partition：旧 outbox 冻结，不复制、不上传；提示用户导出或清理。
- 修改 `server.domain` 后不得继续使用旧 origin 的 `remoteUpdatedAt`/watermark。
- 切换日期不是切换 partition；只改变当前查询 key 和 UI 选择，不重建数据库。

---

## 8. 冲突、删除与并发上限

### 8.1 三方差异

冲突判定必须有三个输入：

- `base`：本客户端最后一次成功同步时的远端文档；
- `local`：当前本地文档；
- `remote`：本次 RMW 读到的远端文档。

仅比较 `local` 与 `remote` 无法知道“这是本地刚改的”还是“远端刚改的”，会把正常的本地更新误判为冲突，也无法合成正确删除。

`applyRemote()` 不是无条件的“远端覆盖本地”：dirty/conflict 状态下只能记录 remote 证据，不能改本地值或清 outbox；否则全量升级/对账会静默吞掉用户未上传修改。

### 8.2 合并粒度

| 文档                        | 合并单位                                    | 冲突呈现                           |
| --------------------------- | ------------------------------------------- | ---------------------------------- |
| `classworks-data-*`         | 科目条目（`/homework/<subject>`）与考勤数组 | 按日期/科目/条目展示业务描述       |
| `sentence-info`             | 对象字段                                    | 字段级；未知字段保留               |
| `classworks-list-*`         | 整个数组                                    | 显示名单长度/差异，默认不自动合并  |
| `classworks-config-subject` | 整个数组                                    | 显示新增/删除/改名，默认不自动合并 |
| `es_list` / `es_<id>`       | 整个文档或列表项                            | 显示考试名称/科目                  |
| 未知文档                    | 整个值                                      | 只提供云端/本地选择                |

非重叠字段可以自动合并，但必须满足：

1. 每一方相对 base 的修改路径可计算；
2. 两方没有同一路径的不同值；
3. 没有“一方删除、另一方修改”同一路径；
4. 合并结果能通过 normalizer；
5. 合并后不改变未知字段。

任何不满足项 → `conflict`，不写云端。

#### 8.2.1 三方合并判定

把对象文档展开为叶子路径，数组视为一个原子叶子：

```text
pathChange(base, value):
  absent base + present value       -> add(value)
  present base + absent value       -> delete
  both present + deepEqual          -> unchanged
  both present + not equal          -> modify(value)

for each path in union(diff(base, local), diff(base, remote)):
  L = change(local, path)
  R = change(remote, path)

  if L absent: take R
  if R absent: take L
  if L == R: take L
  if L.kind == delete and R.kind == modify: conflict
  if R.kind == delete and L.kind == modify: conflict
  if L.kind == add and R.kind == add and L.value != R.value: conflict
  if L.kind == modify and R.kind == modify and L.value != R.value: conflict
  else: take the non-empty side

after merge:
  normalizeDocument(merged)
  if unknown schema/shape: conflict
  if no conflict: outbox.base = remote; outbox.desired = merged
```

补充：

- 删除必须同时生成 tombstone；合并后的可见对象不包含被删除路径。
- 未知字段在 base/local/remote 中都按普通叶子处理；不因 normalizer 不认识就删除。
- 数组（考勤、名单、通知）是原子叶子，任何双方同时改动都冲突，不做元素级自动合并。
- 路径集合必须用规范化对象计算；Vue reactive 代理先转为普通值，避免把代理对象写入 IDB。
- 自动合并不等于自动覆盖：只有“无重叠且无删除/修改冲突”才允许上传；任何不确定都停下让用户决定。
- 合并前后都必须保留 `schema` 与 `_meta` 的不可变/单向升级约束。

### 8.3 冲突交互

- 模态不可误关、不会被普通消息挤掉；只在对应 key 上冻结，其他 key 仍可后台同步。
- 业务语言展示：日期、科目、具体条目的“云端值 / 本地值 / 变更类型”；禁止直接展示 JSON 字段名或键名。
- 三个动作：
  1. **沿用云端**：本地替换为 remote，清除该 key 的 outbox，记录决议。
  2. **尝试合并**：展示合并预览，用户第二次确认后才上传；预览失败则不得提供“盲目合并”。
  3. **沿用本地**：明确标记为覆盖云端，重新以 remote 为 base 上传。
- 未知 schema 的第四种处理是“查看/导出后选择”，不能自动修复。
- `GlobalMessage` 现有死按钮问题必须消灭：冲突使用专门组件与明确的 action dispatcher，并做点击测试。

### 8.4 删除

- 对象文档内条目删除写 tombstone，同时把条目从可见的 `homework`/`attendance` 结构中移除；读取投影再按 tombstone 过滤。旧客户端不读取 `_meta`，因此只能保证“读到的新副本不显示已删项”，不能阻止它用旧本地副本重新加回。
- tombstone 的 `deletedAt` 仅展示/保留，不参与本地时钟比较；冲突由 base/remote/local 结构判断。
- 整键删除只能由用户明确的“删除此日期”或维护操作触发；UI 删除单条作业绝不 DELETE 整个 board key。
- 数组文档（名单、考试列表、通知列表、科目配置）没有可隐藏的 `_meta`，删除只能提交完整数组；旧客户端并集或旧本地覆盖都可能把元素加回。该限制不得被“tombstone”一词掩盖。
- tombstone 外还有本地独立记录，防止旧客户端抹掉 `_meta` 后短时间重新加回；跨设备无法完全保证。

### 8.5 客户端-only 的硬上限

官方 KV v1：

- `POST /kv/:key` 是全量覆盖，没有 `If-Match` / revision；
- `updatedAt` 是服务端写入时间，不是客户端可用的 CAS；
- 没有持久 change log；Socket 历史仅内存；
- 删除整键不会留下可对账的 `updatedAt`。

因此：

- 可以做到“检查后再写”，但检查与写入之间仍可能被另一个客户端插入；
- 不能承诺“两个客户端同时编辑同一字段绝不覆盖”；
- 不能承诺“离线删除在任意旧客户端上绝不被加回”；
- 不能承诺“所有删除都能在窗口内发现”。

这些必须在产品文案和验收中明确，不得把 RMW 写成强一致。若需要强保证，使用 §11 的可选 v2。

---

## 9. HTTP 传输层契约

### 9.1 API

```js
// 仅示意契约，不是实现代码
httpClient.request({
  method, // GET/POST/...
  url, // 已由 kvApi 组装
  headers, // 不含 token 明文日志
  body, // 仅 POST
  signal, // 调用方取消
  timeoutMs, // 硬上限
  phase, // session|sync|realtime|health|auth|auxiliary
  trigger, // startup|local-commit|event|timer|manual
  expect: 'json' | 'empty' | 'text',
})
// -> { data, status, headers, durationMs } 或抛 HttpError
```

### 9.2 超时与取消

| 请求                 | 单次超时        | 传输层尝试                              | 总预算                 |
| -------------------- | --------------- | --------------------------------------- | ---------------------- |
| `/check`             | 3 秒            | 1                                       | 3 秒 + 退避            |
| 会话 GET             | 6 秒            | 1（由 SessionService 决定是否重新发起） | 8 秒                   |
| 业务 GET（前台事件） | 8 秒            | 1                                       | 8 秒                   |
| 业务 GET（后台对账） | 15 秒           | 1                                       | 单轮 45 秒             |
| 业务 POST            | 15 秒           | 1                                       | 结果未知进入 verifying |
| SW 静态资源          | 由 Workbox 控制 | 不涉及 API                              | 不进入业务预算         |

实现使用 `AbortSignal.any([callerSignal, AbortSignal.timeout(ms)])`（2024 起广泛可用）；若目标浏览器需要兼容旧版本，使用手写 `AbortController` + `setTimeout` 并 `clearTimeout`。`AbortError` 与 `TimeoutError` 必须区分。

### 9.3 错误模型

```text
HttpError.kind:
  'aborted'       { signal reason }
  'timeout'       { timeoutMs }
  'network'       { cause }
  'http'          { status, code, body }
  'auth'          { status: 401 }
  'forbidden'     { status: 403 }
  'rate_limited'  { resetAt }
  'not_found'     { key }
  'server'        { status >= 500 }
  'parse'         { contentType }
```

- 4xx（除 408/429）不重试。
- 401 → `auth=unauthorized`，不重试，不把应用判为离线。
- 403 → `forbidden`，不重试。
- 404 在“按 key 读取”中表示确认不存在；在“整键列表/更新”中表示契约错误。
- 429 只由 scheduler 暂停，不直接弹全屏 modal；RateLimitModal 仅保留用户可见的阻断场景。官方 429 body 可能是纯文本，不是统一 JSON，禁止依赖 body 结构做控制流。
- 解析成功响应中的 `RateLimit-*`，更新预算；失败不依赖 body 文本。
- 500/502/503/504 与网络错误交给调度层做有界退避，传输层只抛一次。

### 9.4 请求头与安全

- 统一使用 `x-app-token`（官方认证支持 Authorization Bearer，但为减少头种类和日志风险选一种）。
- `credentials: 'omit'`；不携带 cookie。
- `cache: 'no-store'` 作为额外防线；**不能替代 SW 路由排除**。
- 默认不把 token 放 query。现有 `dataProvider.js:631-708` 的 `getKeyCloudUrl()` 是用户主动“复制含凭证云端地址”的既有功能（`KvDatabaseCard.vue:1120-1178`、`ExamConfigEditor.vue:1464-1484`），不能在不提供替代能力时静默删除；但它必须从普通业务 API 中隔离：
  - 标记为高级/调试操作，二次确认并在界面显示“链接含访问凭证”；
  - 不进入日志、Sentry、Referrer 或消息历史；
  - 若产品需要可分享链接，必须使用 v2 的短期 share token，不能继续把长期 KV token 放进 URL；
  - 日常 SyncEngine、分享、QR 码和导出都不得使用该 URL。
- v1 不发送 `If-None-Match` / `If-Modified-Since`：官方 304 仍计限流，且 ETag 未暴露给跨域 JS，不能作为对账基础。
- v1 不额外添加 `X-Client-Request-Id` 一类逐请求自定义头：`x-app-token` 已触发预检，增加头组合只会扩大 `Vary` 维度；请求 id 只留在本地观测。
- key 作为路径段必须 `encodeURIComponent`；query 参数用 `URLSearchParams`；origin 去尾部斜杠。禁止把 token 放 query，唯一例外见下方“复制含凭证地址”的高级操作。
- `redirect: 'error'`，防止跨域重定向把自定义 token 头带到未预期 origin；`referrerPolicy: 'no-referrer'`。
- 日志只记录 path template、status、duration、phase、attempt、rate remaining；不记录 query/body/header。
- 对外错误文案不暴露服务端路径、token、原始 JSON。

### 9.5 去重

- 单个 SessionService 对 `_token` / `_info` 做 promise 单飞；完成后按 TTL 缓存。
- SessionService 自身不做“循环重试”；失败由可见性/联网/手动刷新/Connectivity 调度重新解析，避免在登录页出现请求风暴。
- SyncEngine 对 `(partitionId, key, 'get')` 做单飞；同一 key 的 RMW 由写队列串行。
- GET 去重不跨 token、origin 或 partition。
- POST/DELETE 永不共享 promise，即使重试也必须走显式状态机。
- Query 库、SW、Axios 不再额外缓存。

### 9.6 重试与退避矩阵

“传输层不重试”不等于“永不重试”；重试只在调度层，且有明确上限。

| 场景              | 单轮尝试      | 间隔                                        | 最终行为                                         |
| ----------------- | ------------- | ------------------------------------------- | ------------------------------------------------ |
| 会话 GET（启动）  | 1             | 不内部重试                                  | 页面可用本地数据；等待联网/可见/手动事件重新解析 |
| 前台单键 GET      | 最多 2        | 300ms + full jitter                         | 本轮失败；保持旧本地值；下一轮对账或事件再试     |
| 后台清单/单键 GET | 每轮最多 2    | 500ms + full jitter，轮总预算 45 秒         | 记录失败，下一周期按 15/30/60 秒退避             |
| 窗口对账失败      | 1 轮          | 断连 15→30→60 秒；正常 60 秒                | 成功清零；不产生请求风暴                         |
| Outbox 网络/5xx   | 1 次 POST     | 2→5→15→30→60 秒，上限 5 分钟，full jitter   | 保持 outbox；可见/联网/手动可提前唤醒            |
| POST 结果未知     | 0 次盲目 POST | 先 GET verifying                            | 成功/重试/冲突三分支                             |
| 429               | 0             | `Retry-After` 或 `RateLimit.reset` + jitter | 所有非必要请求暂停                               |
| 401/403           | 0             | 无                                          | 暂停 outbox/对账，等待配置/权限变化              |
| 400/413/422       | 0             | 无                                          | `blocked`；保留本地、显示诊断，不自动重试        |
| schema/冲突       | 0             | 无                                          | 冻结该 key，等待用户                             |
| 全量审计失败      | 1 轮          | 30 分钟后，或下一日                         | 不应用删除，不阻塞 UI                            |

- full jitter 由可注入的随机源生成，测试固定种子。
- 失败计数按“任务”而不是按 HTTP 请求；不要在每次渲染/每次 watch 时清零。
- 成功一次真实请求后，网络/5xx 退避可清零；429/401 的成功与否按各自状态机处理。

### 9.7 观测事件

```js
{
  ;(id,
    ts,
    phase,
    trigger,
    originIdHash,
    method,
    routeTemplate,
    keyHash,
    attempt,
    status,
    outcome,
    durationMs,
    abortedBy,
    rateRemaining,
    rateResetAt,
    deduped,
    bytesIn)
}
```

仅在内存环形缓冲（默认 500 条）与设置页诊断展示；生产聚合指标发 Sentry breadcrumb/计数，默认不逐请求上报。

---

## 10. 技术选型：采用与拒绝

### 10.1 传输层

| 方案                | 结论       | 分析                                                                                                                  |
| ------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------- |
| 原生 Fetch + 薄封装 | **采用**   | 浏览器原生、`AbortSignal`、响应头/状态显式、无拦截器歧义；跨域自定义头已存在，不因 Fetch 增加预检类别                 |
| Axios 1.x           | 迁移后移除 | 现有拦截器承担隐式重试、限流 UI、错误文案与全局副作用；继续使用会把所有权问题藏起来。服务器端可保留 Axios（OAuth 等） |
| `ky` / `ofetch`     | 不采用     | 额外依赖解决的不是本项目主要问题；仍需要自建同步状态机与错误分类                                                      |
| `openapi-fetch`     | 不采用     | 本项目纯 JS、禁止 TS；官方 API 不受本仓库控制。没有生成类型收益，反而引入 schema 维护成本                             |

Fetch 的注意点：

- 只有网络错误才 reject；必须显式检查 `response.ok`。
- 204 无 body，不能调用 `.json()`。
- 304 默认是正常 Response，但本方案不以条件请求为基础。
- `AbortSignal.any/timeout` 是现代浏览器能力，需保留手写兜底。
- 不因“原生”就免去请求头、错误解析和 body 限制测试。

### 10.2 远程查询缓存

| 方案                 | 结论          | 分析                                                                                                                                                                                                |
| -------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TanStack Query Vue   | **v1 不采用** | 业务文档全部走本地仓库后，只剩会话端点；通用查询库会新增第二套缓存/失效语义。其默认行为（数据默认 stale、窗口聚焦/重连自动 refetch、失败默认重试 3 次）还必须在全局逐项关闭，否则会制造新的重复请求 |
| Pinia Colada         | 不采用        | Vue-first、体积小，但同样不理解 outbox、CAS、tombstone、冲突；引入后仍需自研同步内核，收益不抵双抽象成本                                                                                            |
| 手写全部查询状态     | 不采用        | 仅对**会话级**请求使用极简单飞 + TTL，不做通用缓存；业务文档由仓库投影，不需要第二套 query cache                                                                                                    |
| 自建通用 QueryClient | 不采用        | 会重复造缓存库并产生新抽象；会话单飞是小型、可测试的基础设施                                                                                                                                        |

**重新评估触发条件**：若未来出现 ≥5 个非本地业务远程读取资源（服务端搜索、无限分页、远端报表），再评估 TanStack Query；届时只允许它管理“可丢弃的远端读取”，不得接管文档写入或 outbox。

### 10.3 实时

| 方案                                   | 结论       | 分析                                                                      |
| -------------------------------------- | ---------- | ------------------------------------------------------------------------- |
| 保留 Socket.IO + 自建 RealtimeBridge   | **采用**   | 服务端已有房间、事件历史、token join；重写传输层会破坏现有能力            |
| 原生 WebSocket                         | 不采用     | 需要自行处理房间、重连、心跳、回退、鉴权；服务端是 Socket.IO              |
| 把 Socket 事件当可靠消息               | 不采用     | Socket.IO 默认至多一次；服务端历史只在内存、进程重启丢失                  |
| 连接状态恢复 `connectionStateRecovery` | 不作为依赖 | 需服务端开启；官方部署未由本仓库控制。使用 `get-event-history` + 对账兜底 |

### 10.4 本地存储

| 方案                | 结论           | 分析                                                                         |
| ------------------- | -------------- | ---------------------------------------------------------------------------- |
| `idb` + 明确事务    | **采用**       | 已有依赖；可控制 objectStore/index/version；跨 store 原子事务满足文档+outbox |
| Dexie               | 不采用         | 可提供 liveQuery/schema，但新增抽象；当前团队已有 `idb` 使用经验             |
| localStorage        | 不用于业务数据 | 无事务、容量小、同步 API 阻塞；只保留设置                                    |
| 自研 IndexedDB 封装 | 不采用         | 已有 `idb`，只需薄封装                                                       |

### 10.5 CRDT / 自动合并

| 方案                             | 结论     | 分析                                                                                                                      |
| -------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------- |
| Yjs / Automerge / 自研 CRDT      | 不采用   | 服务端只存整份 JSON，旧客户端无法理解 CRDT 二进制；会改变数据格式并需要长期迁移；产品明确要求冲突时用户决策而不是自动消失 |
| 三方 diff + tombstone + 用户决议 | **采用** | 与现有文档形状兼容；风险可见；无需服务端改动                                                                              |
| 纯 LWW（仅比较 updatedAt）       | 不采用   | 会静默丢失一方修改；无法处理删除加回                                                                                      |

### 10.6 浏览器高级能力

| 能力                      | 使用方式                                            | 不使用方式                                                         |
| ------------------------- | --------------------------------------------------- | ------------------------------------------------------------------ |
| Web Locks                 | 常规同步用 task-scoped 批次锁；首次升级用整段独占锁 | 不把锁当成数据事务，也不在常规同步中终身持有                       |
| BroadcastChannel          | 标签页间失效和状态广播                              | 不传大文档/凭据                                                    |
| `AbortSignal.any/timeout` | 统一取消预算                                        | 不吞掉 AbortError                                                  |
| Background Sync API       | **不依赖**                                          | 不用于关键写入；浏览器覆盖有限，触发时机不可控，页面关闭不保证执行 |
| Service Worker            | 仅缓存 app shell/静态资源                           | 不缓存业务 API、Socket、`/check`                                   |
| `sendBeacon`              | 不用于业务写入                                      | 无法可靠处理鉴权、JSON 结果和冲突                                  |

### 10.7 服务端方案

| 方案                                   | 结论             | 分析                                                             |
| -------------------------------------- | ---------------- | ---------------------------------------------------------------- |
| 直接使用官方 KV v1                     | **本次采用**     | 无服务端改动、部署最简；以本地优先和冲突 UI 接受 LWW 上限        |
| 本仓库自建 BFF 代理官方 KV             | 不采用           | 生产后端仍官方；代理会增加凭据暴露、延迟、运维和一致性问题       |
| 自有后端 v2（revision/CAS/change log） | **可选，另立项** | 只有掌握部署与数据迁移时才成立；本文给出最小契约，不作为本次依赖 |
| 服务端自动合并                         | 不采用           | 官方不可改；自动合并会掩盖冲突，无法让用户确认                   |

### 10.8 依赖与构建影响

| 项                  | 结论                                                                                                                       |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 新增运行时依赖      | **0**；使用现有 `idb`、`socket.io-client`、`ratelimit-header-parser`、`uuid` 与浏览器原生 Fetch/Web Locks/BroadcastChannel |
| 移除 web 运行时依赖 | `axios`（确认无遗漏调用点后才从 `package.json` 删除；server 依赖不受影响）                                                 |
| 新增 devDependency  | `fake-indexeddb`（事务测试）、Playwright（浏览器 E2E）按实施需要申请；不属于运行时抽象                                     |
| 构建配置            | 除 SW 路由和默认 origin 外不改；如需改 `vite.config.mjs` 必须单独批准                                                      |
| 类型体系            | 继续纯 JS；用 JSDoc + 测试表达契约，不生成 `.ts`/`.d.ts` 体系                                                              |
| 包体                | 减少 Axios 及其拦截器；不增加 TanStack/Colada/CRDT 包体                                                                    |

### 10.9 其他候选技术

| 候选               | 结论         | 分析                                                                                                                                    |
| ------------------ | ------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| RxJS / 响应式流    | 不采用       | 当前问题是持久状态与调度所有权，不是流组合；会引入订阅生命周期、调试与打包成本                                                          |
| XState             | 不采用       | 状态机思想成立，但单键状态数量少；用显式 `state` 字段和纯函数测试更直接，避免框架耦进业务                                               |
| Zod / Valibot      | 不采用（v1） | 运行时空值校验有价值，但默认对象解析可能丢未知字段；本方案的 normalizer 必须保留未知字段。若未来格式复杂化，再以 `passthrough` 严格评估 |
| SQLite WASM / OPFS | 不采用       | 强事务与查询能力诱人，但需要额外 WASM/CSP/跨源隔离与多标签协调，迁移成本和静态部署风险远高于当前规模                                    |
| localForage        | 不采用       | Promise 包装但仍无跨 store 事务，不能满足文档 + outbox 原子提交                                                                         |
| JSON Patch 库      | 不采用       | 本方案数组按整组冲突、对象按受控路径；引入通用 patch 会扩大合并语义，反而增加误合并风险                                                 |
| GraphQL / BFF 聚合 | 不采用       | 官方后端没有 GraphQL；BFF 不解决 CAS/变更日志，还新增运维面                                                                             |
| SSE 替代 Socket    | 不采用       | 服务端已有 Socket.IO 房间和历史；替换无收益                                                                                             |

---

## 11. 可选后端 v2 接口设计

> **前置条件**：只有自有部署、可迁移数据、可承担旧客户端兼容时才实施。生产 web 本次不得依赖这些端点。
> 目标不是“更 RESTful”，而是解决 v1 的四个硬缺口：无 CAS、无删除记录、无持久增量游标、无法幂等重试。

### 11.1 资源与端点

| 端点                             | 作用                                                | 关键语义                                                                      |
| -------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------- |
| `GET /v2/session`                | 一次返回服务器时间、设备、namespace、role、能力开关 | 替代首屏 `_token` + `_info` 两次请求                                          |
| `GET /v2/changes?cursor=&limit=` | 持久变更流                                          | cursor 为不透明十进制字符串；过期 cursor 返回 410，客户端转全量；支持断线补齐 |
| `GET /v2/documents/:key`         | 获取文档                                            | 返回 `{value, revision, updatedAt, deleted}`                                  |
| `PUT /v2/documents/:key`         | 条件写整文档                                        | `If-Match: "<revision>"`；`Idempotency-Key`；成功 revision+1                  |
| `POST /v2/documents:batchGet`    | 批量获取变化文档                                    | 请求 `[{key, revision}]`，只返回缺失/变化项                                   |
| `POST /v2/documents:batchMutate` | 批量逐项条件写                                      | 每项独立 baseRevision/opId/result，不要求全有或全无                           |
| `DELETE /v2/documents/:key`      | 删除整键，保留 change log/tombstone                 | 用 `If-Match` 带 baseRevision；删除事件进入 changes                           |
| `GET /health/live`               | 进程存活                                            | 无认证、无 DB、无业务逻辑                                                     |
| `GET /health/ready`              | 依赖就绪                                            | 可选 DB 检查，不暴露内部细节                                                  |

自有部署的 CORS 必须：

- 预检 `Access-Control-Max-Age` 生效（避免 `app.options` 与 `app.use(cors)` 两套配置互相覆盖）；
- 只允许实际使用的 `Content-Type`、`x-app-token`、`If-Match`、`Idempotency-Key`；
- 暴露 `ratelimit-policy`、`retry-after`、`ratelimit`；
- 不在 `Access-Control-Allow-Origin` 与 credentials 上使用互斥组合；
- 对 `PUT/DELETE` 的 `If-Match` 做明确允许。

### 11.2 数据模型

```text
Document
  deviceId, key, value, revision (BigInt), deletedAt?, updatedAt, updatedBy

ChangeLog
  seq (global monotonic), deviceId, key, revision, action, opId?, createdAt
  index (deviceId, seq), retention >= 30 days

IdempotencyRecord
  deviceId, opId, requestHash, responseStatus, responseJson, createdAt
  unique(deviceId, opId), retention >= 7 days
```

- `revision` 与 `cursor` 在 JSON 中都使用十进制字符串，避免 BigInt 无法序列化；服务端内部使用整数/BigInt。
- `revision` 每个 key 单调递增；旧 v1 客户端写入也必须让 revision+1 并追加 change log，这样新客户端能检测旧写。
- `PUT` 在事务中比较 revision；不匹配返回 409，并附带最新 revision（是否附带 value 由大小策略决定）。
- `Idempotency-Key` 重复请求返回首次结果，不重复广播。
- 删除写 tombstone；change log 保留比 tombstone 更久。
- 广播 payload 只包含 `{key, revision, action, cursor, originClientId}`，客户端再按需拉值。

### 11.3 迁移策略（若实施 v2）

1. 服务端为 KVStore 加 revision；历史数据 revision=1。
2. 先双写/兼容：v1 POST、`_batchimport` 的每个 key、v1 DELETE 都更新 revision + change log；v1 DELETE 需写逻辑 tombstone/删除事件后再按保留策略物理清理，否则 v2 客户端看不到旧版删除。v2 PUT 同时兼容读取旧文档。
3. 客户端 feature detect：`GET /v2/session` 成功才走 v2；否则回退 v1 方案。
4. 灰度以 device namespace 为单位，不做同一设备内混用。
5. 旧客户端仍可写 v1，但服务端 revisions 保证新客户端能发现变化；旧客户端没有 CAS，仍可能产生冲突。
6. 等所有活跃客户端升级后，再关闭 v1 写或保持兼容代理。

### 11.4 后台功能 API 划分

| 平面     | 端点                                                        | 调用者          | 权限                                                |
| -------- | ----------------------------------------------------------- | --------------- | --------------------------------------------------- |
| 数据平面 | `/v2/documents*`, `/v2/changes`                             | SyncEngine      | 设备 token；只读 token 禁写                         |
| 会话平面 | `/v2/session`                                               | SessionService  | 设备 token                                          |
| 实时平面 | Socket rooms / events                                       | RealtimeBridge  | join token                                          |
| 管理平面 | `/v2/admin/apps`, `/v2/admin/devices`, `/v2/admin/accounts` | dashboard + JWT | 账号/管理员；大屏不可调用                           |
| 运维平面 | `/health/*`, `/metrics`                                     | 监控系统        | 独立 token/网络 ACL                                 |
| 后台任务 | `POST /v2/admin/tasks/import`、`GET /v2/admin/tasks/:id`    | dashboard       | JWT；任务写 DB 表，由 worker 执行，不在请求内扫全库 |

后台任务使用 Postgres job 表 + 单/多 worker 即可，不引入 Redis/RabbitMQ；任务必须幂等、带重试上限和死信状态。

---

## 12. 迁移与实施顺序

### 12.1 Provider 与设置迁移

新增规范设置（命名可按实现调整，但语义固定）：

```text
storage.mode: 'local' | 'synced'
storage.origin: 'official' | 'custom'
server.domain: string   // 仅 custom
```

旧值映射：

| 旧 `server.provider`                    | 新语义                        | 处理                                                                                                    |
| --------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------- |
| `local` / `kv-local`                    | local                         | 纯本地；不创建网络同步任务                                                                              |
| `kv-server` / `dual-server`             | synced + custom origin        | 使用 `server.domain`；获得本地副本与 outbox                                                             |
| `classworkscloud` / `dual-cloud`        | synced + official origin      | 使用官方主站；不再有备站自动轮换                                                                        |
| `sync.enabled=false`                    | synced（保留云端数据源）      | 旧设置只关闭“后台同步”，不关闭云端读写；映射到 local 会换掉用户数据源。首次启动说明该设置已由新调度替代 |
| 旧 `local` 严格分支                     | local                         | 合并到同一实现，不再保留不可达分支                                                                      |
| `refresh.auto` / `refresh.interval`     | 退役                          | Socket 精确失效 + 60 秒兜底已替代无条件整份自动刷新；保留设置页说明                                     |
| `sync.minInterval` / `sync.maxInterval` | 退役                          | 新调度使用固定/自适应节奏，不再由 600～1200 秒随机器驱动                                                |
| `edit.refreshBeforeEdit`                | 语义改为编辑 session 基线校验 | 打开编辑不再阻塞网络；远端变化在保存时检测并冲突                                                        |

实施时必须：

- 更新 `apps/web/AGENTS.md` 中“五种 provider 模式”的兼容约定，否则后续 agent 会按旧规则重写分支。
- 设置迁移必须只有一个入口：设置 UI、URL 预配置、文件导入、旧 localStorage 迁移都调用同一 `migrateStorageSettings()`；禁止各页面自行解释 provider。
- 保留旧设置值读取一版，写入新值；不保留旧代码分支。
- 在发布说明中明确：原“仅云端”模式将拥有本地副本和离线编辑能力；这是产品语义变化，不是隐藏升级。
- 在发布说明中明确：旧数据首次启动会进入一次性全量升级向导；完成前为本地只读；升级可断点续跑，不会上传本地独有数据。
- 在发布说明中明确：自动出勤规则成为本机展示 overlay，不再因后续保存被顺带写入云端；用户手动编辑考勤仍会正常同步。若要跨设备自动规则，另立共享规则设计。
- `sync.enabled=false` 不得被映射成 `local`：旧设置只停掉周期后台同步，云端读写仍在；新方案保留 synced，并在首次启动说明新的调度模型。真正要纯本地必须由用户显式切换。
- Provider / namespace 切换是**数据分区迁移事件**，不是只改一个 setting：
  - local → synced：预览本地文档数量，复制到目标 partition（不改源分区），标记 `localOnly=true`、`remoteUpdatedAt=null`；由升级向导或一次显式全量对账建立完整副本，禁止静默批量 POST 全库；
  - synced → local：把当前分区投影复制到 local 分区，用户可选择保留或清空云副本；不偷偷删除任何一侧；
  - token/namespace 变化：检测到不同 partition 时暂停同步，提示导出/保留旧分区，禁止旧 outbox 跨分区上传；
  - 所有分区迁移分批、幂等、可取消；复制失败不影响源数据。
- 旧 `server.siteKey` 仅识别为 legacy 配置：若没有 kvToken，提示用户完成认证；不把 `x-site-key` 当作新方案的第二套鉴权协议，也不静默发送。
- 统一 origin 解析：移除 `serverRotation.js` 与 `CLASSWORKS_CLOUD_SERVERS`；默认官方 origin 来自 `@classworks/shared` 和 CI 的**唯一正确值**。

### 12.2 P0：先止血（独立于重写）

| 项         | 动作                                                                                                                                                                                               | 风险                                                                                                                                 |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 默认服务端 | `packages/shared/constants.js:1` 与 `.github/workflows/*.yml` 的 `VITE_DEFAULT_KV_SERVER` 改为可用主站；删除备站默认；确保 `settings.js:56-58`、`dataProvider.js:650-667` 不再各自维护第三套默认值 | 默认 `dual-cloud` 的硬编码轮换列表会绕过坏默认值，但 `kv-server`/`dual-server`、部分设置直连与备站回退仍会命中；三处默认值已经不一致 |
| 探针       | 删除自动轮换；如保留诊断，校验 `/check` 的 `status:success` 和 JSON                                                                                                                                | 当前探针只判 HTTP 可达，CF 挑战页也能“成功”                                                                                          |
| SW         | 先移除跨域 catch-all API 缓存；保留静态资源规则                                                                                                                                                    | 旧控制页可能仍由旧 SW 服务，需要更新提示/实测                                                                                        |
| 诊断       | 设置页 `/check` 使用 3 秒超时和统一错误分类                                                                                                                                                        | 裸 Axios 无上界                                                                                                                      |
| 观测       | 增加只读请求计数/phase 标记，不改行为                                                                                                                                                              | 没有基线就无法证明优化                                                                                                               |

P0 不应顺手改数据层，避免在无回归护栏时引入新故障。

### 12.3 P1：契约与测试底座

1. 固化 `kvApi` 端点契约：路径、参数、状态码、响应形状、限流头。
2. 建立 `FakeTransport` 与 `FakeClock`：可注入 200/401/403/404/429/500、延迟、超时、Abort。
3. 在现有 88 个测试基础上加请求计数、错误保真、取消、限流断言。
4. 定义事件观测 schema；设置页只读诊断面板。
5. 记录旧实现基线：首屏、静置 1 小时、编辑 20 次、断线重连、隐藏/恢复。
6. 在独立 preview 部署 + 一次性测试 namespace 上做浏览器验证；不得用生产班级的写 token 做破坏性故障注入。测试数据在结束后导出并清理。

### 12.4 P2：本地层

- 创建 `ClassworksSyncDB`，实现 objectStore/index。
- 实现 key normalizer、深比较、tombstone。
- 实现 `documentRepository.commit()`、订阅、导出；导出包必须同时包含 outbox、未解决冲突和 quarantine 信息，否则“备份”不能恢复未上传内容。
- 实现旧 `ClassworksDB` 的只读导入：
  - 先解析当前 config/session，确定 target partition；未认证的 synced 配置不得猜 partition，先进入“等待认证”，不把旧数据导入错误命名空间；
  - 导入顺序可以先当天 board、常用配置，让首屏尽快可读；但导入范围必须是全库，导入完成不等于升级完成；
  - 其余 key 按批约 100 条导入，`await` 事件循环让 UI 可响应，显示进度；
  - 迁移完成前不清空旧库；
  - 旧 `offline-queue` 只迁移 key 和 addedAt，**不信任旧快照为 base**；进入 dirty 后先对账；
  - 导入文档初始 `remoteUpdatedAt=null`、`remoteDeletedAt=0`、`localOnly=true`；`syncState` 由旧 offline-queue 决定；首次全量升级按 §7.4 合并，不得把“远端没有”直接当删除；
  - 无法解析的旧键不丢弃：写入 `quarantine` 元数据/导出包并在诊断页列出，等待人工处理；
  - 导入必须幂等：按 `[partitionId,key]` 覆盖/跳过已导入项，使用 `migrationDone` 与每批 checkpoint；崩溃重试不得重复 outbox。
- 升级向导与旧库导入共用 checkpoint；只有写入 `upgradeCompletedAt` 才算升级完成，未完成时保持只读。
- 建立 LegacyMirror（回滚 shim，见 §15）。

### 12.5 P3：传输与会话

- 实现 Fetch `httpClient`，所有测试走 FakeTransport。
- 实现 `sessionService` 单飞/TTL/401 失效。
- 迁移认证向导到统一错误处理，但保留用户主动触发。
- 移除组件直接 Axios 的调用点；`fetch` 白名单只留 `uaf`、SW 静态加载和第三方适配器。

### 12.6 P4：同步内核

按依赖顺序实现并接入：

0. `upgradeService` + `UpgradeWizard`（升级门、全量下载、断点、校验）
1. `connectivity`
2. `outboxRunner`
3. `reconcileService`
4. `realtimeBridge`
5. `syncEngine`
6. `conflictService`

每个模块先以纯函数/注入依赖方式测试，再接真实 DB 和 Socket。不要在 `SyncEngine` 中直接写 Vue ref 或 `$message`。

### 12.7 P5：UI 收口

替换顺序按影响面从小到大：

1. 考试/通知/设置卡片；
2. 学生/教师名单；
3. 列表页；
4. 首页 board；
5. 迁移/导入/管理页。

首页最后一个切，因为它是最大回归面。切换期间不得让旧 `downloadData()` 与新投影同时写 `state.boardData`；开发分支可以先编译但**运行时只能有一个 owner**。

需要逐项迁移的主要消费者：

| 类别       | 当前入口                                                                                                 | 目标                                                                            |
| ---------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 首页 board | `pages/index.vue`                                                                                        | DocumentStore(board) + repository 命令；删除 `downloadData/uploadData` 网络语义 |
| 列表页     | `pages/list/index.vue`、`pages/list/[id].vue`                                                            | DocumentStore 列表投影                                                          |
| 考试       | `stores/examStore.js`、`ExamConfigEditor.vue`、`ExamScheduleDialog.vue`                                  | 原 examStore 改为 repository 投影；`es_list`/`es_<id>` 单键失效                 |
| 配置       | `useConfigDefaults.js`、`SubjectManagementCard.vue`、`HomeworkTemplateCard.vue`                          | key 级 normalizer + repository                                                  |
| 名单       | `StudentNameManager.vue`、`StudentListCard.vue`、`TeacherListCard.vue`、`AutoAttendanceCard.vue`         | 本地文档；名称设置端点保留为用户动作                                            |
| 通知       | `usePersistentNotifications.js`、`UrgentTestDialog.vue`                                                  | 单键失效 + repository；不再跟随自动刷新                                         |
| Token/会话 | `useTokenDisplay.js`、`HomeworkGrid.vue`、`ReadOnlyTokenWarning.vue`、`TokenInputDialog.vue`             | SessionService；组件不直连                                                      |
| 数据库管理 | `KvDatabaseCard.vue`、`CloudMigrationDialog.vue`、`SyncSettingsCard.vue`、`DataProviderSettingsCard.vue` | 诊断/维护 API；批量导入显式确认                                                 |
| 认证       | `FirstTimeGuide.vue`、`DeviceAuthDialog.vue`                                                             | AuthService 用户动作                                                            |
| 辅助展示   | `HitokotoCard.vue`、`HitokotoSettings.vue`                                                               | AuxiliaryService，脱离 KV 状态                                                  |
| 导入/导出  | `UafTransferDialog.vue`、`uafExport.js`                                                                  | 本地文档导入导出；远端上传只经 outbox                                           |
| 调试页     | `pages/debug*.vue`、`pages/socket-debugger.vue`                                                          | 保留只读诊断；不得成为生产请求源                                                |
| 首次升级   | 启动门户；设置页“检查升级”                                                                               | UpgradeWizard + upgradeService；不可永久关闭；完成前只读                        |

### 12.8 P6：删除旧分支与 SW 收尾

删除或停用：

- `src/axios/axios.js`
- `src/utils/dataProvider.js`
- `src/utils/providers/kvLocalProvider.js`
- `src/utils/providers/kvServerProvider.js`
- `src/utils/backgroundSync.js`
- `src/utils/networkStatus.js`
- `src/utils/serverRotation.js`
- `src/utils/rmw.js`
- `src/utils/syncHelpers.js`
- `src/utils/pendingWriteSpool.js`
- 对应测试中被新测试替代的旧断言

保留并重构：

- `src/utils/socketClient.js`（移除通用离线事件队列，只保留 join/leave/connect；聊天等应用事件单独设计）
- `src/utils/netRetryPolicy.js`（可保留纯函数测试基础，但不得被传输层隐式调用）
- `src/utils/crossTabLock.js`（改为 task-scoped Web Lock + IDB lease fallback，或由新 lock 模块替代）

**删除 `src/` 文件属于 AGENTS 危险操作，必须单独获得用户同意；本文只定义目标，不自动执行删除。**

### 12.9 数据库迁移与回滚 shim

新应用使用新 DB，旧 DB 保留：

```text
启动
├─ 打开 ClassworksSyncDB
├─ 若为空且旧 ClassworksDB 存在
│  ├─ 读取旧 kv / offline-queue
│  ├─ 迁移到新 documents/outbox
│  └─ 记录 migrationDone=1（升级尚未完成）
├─ 检查 upgradeCompletedAt
│  ├─ 缺失且远端有数据 → 升级向导 → 全量下载 → 校验 → 写完成标记
│  └─ 已完成 → 正常运行新库
└─ LegacyMirror（仅一版）
   ├─ 用户提交/outbox ACK 后，尽力写旧 kv（保持旧版可读）
   ├─ 全量升级的批量远端导入不逐键镜像，避免 1000 次旧库写入拖慢向导
   ├─ 新 outbox 产生时，尽力把 key 加入旧 offline-queue
   ├─ 新 outbox ACK/清理后，尽力从旧 offline-queue 移除同一 key
   └─ 镜像失败不阻塞主流程，但记录指标
```

为什么要镜像：

- 新库版本更高时，旧版回滚若打开旧库不会遇到 `VersionError`；
- 旧版回滚后能读到升级后已同步的数据；
- 待上传 outbox 在旧版 offline-queue 中仍可补写，降低回滚丢失。

限制：

- 镜像不是第二真相源，不能被新代码读取为权威；它只是回滚兼容层。
- 全量升级的批量远端导入不逐键镜像：否则 1000 次下载会放大成 1000 次旧库写入；回滚后的旧版仍可从云端重新拉取。
- 旧 `kv` 的值是 JSON 字符串；镜像必须按旧格式序列化，不能把结构化对象直接塞进去。
- 镜像使用尽力而为语义，不能保证崩溃时刻完全一致；回滚前仍需导出备份。
- 旧版会按自己的合并规则处理 tombstone/schema；新方案只能降低损失，不能保证旧版不覆盖。
- 稳定运行后，下一版本删除镜像与旧库清理必须单独审批并保留导出。

### 12.10 发版门槛

发布前必须同时满足：

- P0 的默认 origin、SW、诊断修复已进入同一产物。
- 新代码中无组件直接调用业务 API。
- 88 个旧测试中仍有效的断言全部通过；新测试覆盖 §13。
- 浏览器实测 API 不被 SW 缓存、断网重连、关闭页面重开、两个标签页、429、401、2300 次以上键的全量升级与断点续跑。
- 首次升级向导在 preview 上完成 1000+ key 全量下载；50% 中断可续跑；完成前编辑被拦截且 POST=0。
- `pnpm --filter @classworks/web run lint:check`、`test`、`build` 通过；根 `format:check` 通过。
- 回滚版本、旧 DB 打开测试、导出恢复流程演练完成。
- 发版说明明确 provider 语义变化、同步节奏变化和“官方 KV 无 CAS”的限制。

---

## 13. 测试矩阵与负向验证

### 13.1 纯函数单测

| 用例                     | 期望                                             |
| ------------------------ | ------------------------------------------------ |
| board v1（无 schema）    | 正常归一化，不弹冲突，不因缺 schema 发 POST      |
| board v2                 | 保留未知顶层字段、tombstone、科目                |
| 未知 schema              | `SCHEMA_UNSUPPORTED`，冻结，不写                 |
| 数组文档不带 schema      | 按 key normalizer 成功；不被包成对象             |
| `notification-list = {}` | 归一为 `[]`，删除通知不会复活                    |
| 深比较不同键顺序         | 相等；数组顺序不同则不等                         |
| 两方非重叠修改           | 可合并，且未知字段保留                           |
| 同一路径不同值           | 冲突                                             |
| 一方删除、一方修改       | 冲突                                             |
| tombstone 过滤           | 投影中不出现；源数据保留                         |
| tombstone 超限/过期      | 不静默丢；需审计/提示                            |
| 未知元素字段             | normalizer 不丢字段                              |
| `_keys` 禁止使用         | 架构测试/代码扫描失败                            |
| 默认 origin              | 不得出现已知不可用备站                           |
| 旧库首次升级             | 本地独有键不删除、不批量 POST；标 `localOnly`    |
| 远端 rename/reorder      | 不因无关字段顺序变化产生冲突                     |
| tombstone + 旧客户端     | 远端读取不显示已删项；旧本地重加被识别为已知限制 |

### 13.2 升级门与全量升级

| 用例                        | 期望                                                    |
| --------------------------- | ------------------------------------------------------- |
| `total_rows=0`              | 不弹向导；写 `upgradeCompletedAt`；不下载任何 value     |
| `total_rows>0` 且无完成标记 | 弹向导；编辑被拦截；SyncEngine 不启动上传               |
| 无 token / 401              | 先认证；不进入下载；不写完成标记                        |
| 离线                        | 显示“需要联网”；本地只读；联网后可重试                  |
| 稍后 → 刷新/写入            | 向导重开；只读；无 outbox、无 POST                      |
| 全量 250 keys               | 3 页清单 + 250 次 GET；cursor 完整；无 `_keys`、无 POST |
| 50% 中断续跑                | 最多重复一页 GET；最终完成；无重复文档、无缺口          |
| 升级中 429                  | 降为 2 并发并等待 reset；不丢 cursor                    |
| 升级中 401                  | 暂停；认证后继续；不写完成标记                          |
| 扫描中远端更新              | delta 追平为最新值；不无限重扫                          |
| 扫描中 key 404              | 按 `localOnly`/dirty 规则标记删除或冲突                 |
| `total_rows` 变化 >10%      | 多做一轮 delta；不做删除                                |
| 校验数量不符                | 不写完成标记；保留 cursor；重启回向导                   |
| 旧库 `localOnly`            | 远端无则保留；不自动 POST                               |
| 旧库 dirty                  | 远端不覆盖；升级后 RMW/冲突                             |
| 两标签同时升级              | 只有一个下载；另一个等待；锁释放后可接管                |
| 配额不足                    | 预检失败；不删旧库；不写完成标记                        |

### 13.3 Outbox / 仓库集成

| 用例                           | 期望                                                                    |
| ------------------------------ | ----------------------------------------------------------------------- |
| 本地写 + 断网                  | commit 成功、outbox=1、UI 保存成功                                      |
| 持续编辑期间网络 500           | 新编辑不清零 attempts/nextAttemptAt；无请求风暴                         |
| 启动发现 uploading 残留        | 转 verifying 先 GET，不盲目 POST；不永久卡住                            |
| 新编辑后的 opId                | 新值有新 opId；重试同一值时 opId 不变                                   |
| 100 次快速编辑同 key           | 只有 1 个 outbox 项；base 不变；desired=最后一次                        |
| 上传中再编辑                   | ACK 不删除新 seq；outbox 保持                                           |
| 草稿打开后远端同 key 变化      | 草稿不被覆盖；保存走冲突或安全合并，不直接 POST                         |
| 草稿基于 A，远端变为 B，保存 C | base=A 做三方比较，不能把 B 当作草稿基线                                |
| POST 超时后远端已是 desired    | verifying 识别成功，不重复 POST                                         |
| POST 超时后远端仍是 base       | 重试一次（有界）                                                        |
| POST 超时后远端是第三方值      | 进入冲突，不覆盖                                                        |
| GET 500                        | 不写、不覆盖                                                            |
| 401                            | 暂停、角色状态、无重试                                                  |
| 403                            | 暂停写、只读可见                                                        |
| 400/413/422                    | blocked、保留本地、无自动重试                                           |
| 2xx 响应契约无效               | verifying，不假定成功                                                   |
| 429                            | 遵循 reset、无风暴                                                      |
| 切 token                       | 旧 outbox 不上传，新分区正常                                            |
| 页面关闭再打开                 | outbox 仍存在，继续                                                     |
| QuotaExceeded                  | 不报保存成功，保留旧值，明确提示                                        |
| 两标签同时 commit              | 事务不丢，一个文档最终一致；同一批次只上传一次                          |
| 旧 DB 导入                     | 全库分批导入；离线队列不产生假 base；导入完成不等于升级完成             |
| 导入中断重试                   | 幂等：不重复 outbox；旧库与升级 cursor 都可续跑                         |
| key URL 编码                   | 含 `/`、空格、中文的 key 请求路径正确，无双重编码                       |
| 新 DB 建库                     | version 1 成功；所有索引存在；布尔字段不建索引                          |
| applyRemote                    | 不创建 outbox、不触发自动保存、不产生 Set 回调；dirty/conflict 不被覆盖 |
| 自动出勤 overlay               | 规则只改展示，不创建 outbox/不发 POST；用户手动编辑才持久化             |
| LegacyMirror ACK               | 旧 offline-queue 同步移除；镜像失败不阻塞主流程                         |
| 任务锁占满                     | 其他页跳过而非排队；释放后下一批次可接管                                |

建议使用 `fake-indexeddb`（devDependency，需批准）或可注入的 DB 适配器；所有事务测试必须覆盖 `tx.done` 与自动提交边界。

### 13.4 对账 / 实时

| 用例                           | 期望                                           |
| ------------------------------ | ---------------------------------------------- |
| Socket 事件同一 key 连发 20 次 | 最多 1 次 value GET                            |
| 一批 >8 个 key                 | 一次窗口对账，不做 8+ 次 GET                   |
| 自身 POST 回显                 | 根据 ACK updatedAt 忽略，不额外 GET            |
| 其他设备写入                   | 单键 GET + UI 局部更新                         |
| 删除事件 + 本地 clean          | 本地标记删除，不 DELETE 整键                   |
| 删除事件 + 本地 dirty          | 冲突，不写                                     |
| 断线 1 分钟后重连              | limit=1000 history + 一次对账；不请求“最近100” |
| history 最后一个已处理 ID 缺失 | 判定历史截断，窗口 + 全量审计                  |
| 断线 3 小时后重连              | 跳过历史，窗口 + 5 分钟内全量审计              |
| history 重复/乱序              | eventId 去重、按序处理不破坏状态               |
| K 窗口溢出                     | 扩 K 后覆盖或安排全量                          |
| 全量删除候选但 metadata 200    | 恢复，不删除                                   |
| 全量过程中 total_rows 变化     | 本轮不应用删除，下一轮重试                     |
| 页面隐藏                       | 无周期请求；可见后仅一次                       |
| 429 后恢复                     | 不早于 reset，带 jitter                        |

### 13.5 浏览器 E2E（Playwright 可选，devDependency 需批准）

| 场景                              | 必须观测                                                                |
| --------------------------------- | ----------------------------------------------------------------------- |
| 首次安装 → 认证 → 首屏            | 远端有数据时进入升级向导；`total_rows=0` 才直接空态；不把空对象当无数据 |
| 两个标签页同时打开                | 同一批次只有一个页取得锁并发请求；本地提交不丢                          |
| 编辑 → 500 → 关闭页 → 重开 → 恢复 | outbox 持久；UI 提示；最终 POST                                         |
| 编辑 → 401                        | 应用不显示“离线”；明确认证失败                                          |
| 编辑 → 429                        | 遵守头；无请求风暴                                                      |
| 断网 → 编辑 → 刷新 → 联网         | 本地恢复、自动上传、只拉变化键                                          |
| SW 旧缓存毒化                     | API 请求绕过缓存；静态资源仍离线可用                                    |
| History 补拉后仍能发现删除        | 全量/对账发现并应用，或正确冲突                                         |
| 1000+ keys 全量升级               | 分页、无 `_keys`、不阻塞 UI、无重复 page；完成后全部 key 本地可读       |
| 大屏 1 小时静置                   | 请求计数达到 §5.5 目标；无 heartbeat/rotation                           |
| 生产 dist 与 preview              | SW 路由与缓存行为一致                                                   |
| 旧版回滚                          | 旧 DB 可打开；LegacyMirror 文档/队列可读；不自动批量 POST               |
| 首次升级 1000 keys                | 全量下载 1000 个 value；进度单调；0 写；可断点续跑                      |
| 升级 50% 关闭页 → 重开            | 从 cursor 继续；最多重取一页；最终写完成标记                            |
| 升级中拒绝（稍后）→ 刷新          | 只读可看；向导再次弹出；编辑被拦截；无 POST                             |

### 13.6 守护测试必须做负向验证

每个新增守卫生效前，必须先制造一次违规：

1. 临时让组件直接 `fetch('/kv/...')`：边界测试必须失败；恢复后必须通过。
2. 临时让 SW 缓存 API：E2E 必须失败；恢复后通过。
3. 临时把 POST 超时当成功：outbox 测试必须失败。
4. 临时关闭 ACK `seq` 校验：并发编辑测试必须失败。
5. 临时把 401 归为 network：状态机测试必须失败。
6. 临时把 `_keys` 加回：请求守卫必须失败。
7. 临时让 `applyRemote()` 写 outbox：远端回显回路测试必须失败。
8. 临时跳过升级门（允许未完成时编辑）：只读/无 POST 测试必须失败。
9. 临时在校验前写 `upgradeCompletedAt`：断点/校验测试必须失败，重启后必须回到向导。
10. 临时让 `applyRemote()` 覆盖 dirty 文档：离线编辑/升级合并测试必须失败。

只跑一遍“全部通过”不算验证。所有负向对照的失败输出要记录在测试说明或提交信息里。

### 13.7 当前命令

```bash
pnpm install
pnpm --filter @classworks/web run test
pnpm --filter @classworks/web run lint:check
pnpm --filter @classworks/web run build
pnpm --filter @classworks/web run build:store
pnpm run format:check
```

验证一律使用 `lint:check`，不得用带 `--fix` 的 `lint`，否则验证会改变被验证对象。

---

## 14. 观测、性能预算与验收

### 14.1 请求计数验收

以“可见、Socket 已连、无编辑、已配置 token”一小时为窗口：

- `GET /kv/_info`：**0 次**（会话初始化/手动刷新除外）。
- `GET /kv/_keys`：**0 次**。
- `HEAD /check` 自动探测：**0 次**。
- `/kv/` 窗口对账：**≤ 62 次**（含抖动）。
- 业务 GET/POST：**0 次**（无编辑、无远端事件）。
- 页面隐藏：周期请求 **0 次**。
- 启动：每个唯一会话资源最多 1 次；board 首屏 **0 次阻塞网络**。
- 断线重连：历史 1 次 + 窗口 1 次；不对所有 key 全量拉值。
- 首次升级（一次性，不计入静置预算）：N 键约 `N + ceil(N/100) + 5 + ≤400` 次读；0 次写；完成后不重复执行。
- 计数分两层：**API 调用数**（fetch/axios 逻辑请求）与**线上 wire 请求数**（含 OPTIONS）。官方 CORS 没有可靠的 Max-Age，预检可能使 wire 接近 2×；这是服务端配置限制，验收不能用它反推客户端还有重复请求，但必须单独记录。

### 14.2 性能验收

在没有旧基线的指标上先测基线再锁阈值，不得凭空承诺。建议目标：

| 指标                   | 目标                                                      |
| ---------------------- | --------------------------------------------------------- |
| 本地 commit P95        | ≤ 100 ms（目标机型）                                      |
| UI 首屏本地可读        | 不依赖网络；本地 DB 可用即渲染                            |
| 单键远端事件到 UI      | P95 ≤ 2 秒（正常网络 + 服务端可推送）                     |
| 同资源重复请求         | 0（测试注入并发拦截）                                     |
| 主线程长任务           | 不因同步/序列化产生 >50 ms 长任务（10 个 board 文档基准） |
| 1000 keys 全量升级     | 3 并发、参考网络下 ≤3 分钟；进度单调；0 写；可断点续跑    |
| 升级中断恢复           | 50% 中断后重开，最多重复一页；最终完成率 100%             |
| 每分钟最多并发业务请求 | 常规读 2、写 1；升级读 3、写 0                            |

### 14.3 状态展示验收

- 本地已保存但未上传：显示“已保存到本地 · 待同步 1 项”，不显示红色离线。
- 401：显示“认证失效，请更新 Token”，禁止把应用判为离线。
- 429：显示限流重置时间，不重复弹多个 modal。
- 冲突：专用模态，不可误关，三项动作可点击，二次确认合并。
- 云端正常且无待同步：不显示常驻消息；仅调试页可看详细状态。
- 自动保存不弹成功提示；用户主动保存才提示。
- 用户主动保存的文案必须区分“已保存到本地，正在同步”与“已同步”；本地事务成功但 outbox 未清空时不得说“云端已保存”。
- 不允许因为 Socket/网络状态变化触发全屏离线弹窗；只有认证失效、未解决冲突等需要用户动作的情况使用阻断 UI。
- 升级未完成：显示只读横幅和“继续升级”；用户尝试编辑时重开向导，不显示普通“保存失败”。

### 14.4 观测看板

至少记录：

- 按 phase（session/sync/realtime/health/auxiliary）请求数；
- 按 endpoint 的 p50/p95；
- 每次启动的去重命中与唯一资源数；
- outbox 数量、最老年龄、失败原因；
- 冲突数量与解决时长；
- Socket 事件数、单键拉取数、批量溢出次数；
- SW 静态缓存命中/失效；
- 401/403/429 次数；
- K 扩窗/全量审计耗时与删除候选数；
- 升级：总耗时、请求数、字节数、resume 次数、失败阶段、delta 轮数、完成率。

敏感字段一律排除。生产上报采样，诊断页保留环形缓冲。

---

## 15. 风险登记与发版回滚

| 风险                              | 概率/影响 | 缓解                                                               |
| --------------------------------- | --------- | ------------------------------------------------------------------ |
| 官方 KV 无 CAS，极端并发覆盖      | 中/高     | 三方 diff、冲突模态、基线检查；明确不承诺强一致；需要时上 v2       |
| 旧客户端抹掉 `schema` / tombstone | 高/中     | 形状只加字段、本地 tombstone、RMW 保真、发布窗口提示；无法彻底解决 |
| 旧 SW 继续服务 API 缓存           | 中/高     | P0 先改路由；发版后实测；更新提示；不能强制刷新打断课堂            |
| 固定 T 移除后漏事件延迟           | 中/低     | 60 秒窗口兜底、每日全量、重连补拉；产品接受上限                    |
| 全量审计并发分页导致误删          | 中/高     | 候选删除二次 metadata 复核；异常扫描不应用删除；失败关闭           |
| 首次全量升级耗时长/中断           | 中/中     | 向导 + 进度 + 断点续跑 + 3 并发 + 429 退避；完成前只读             |
| 升级期间其他设备写入              | 中/中     | delta 追平 + 常规对账；明确不承诺跨 key 原子快照                   |
| 用户拒绝升级                      | 中/低     | 只读 + 每次启动/写入重弹；不静默写入；允许导出                     |
| 升级占满本地配额                  | 低/高     | 预检 `storage.estimate()`；保留旧库；失败不写完成标记，可导出重试  |
| provider 语义迁移引起用户困惑     | 中/中     | 发布说明、设置页解释、可切回 local、备份导出                       |
| 自动出勤行为变化                  | 中/中     | 改为本机 overlay；发布说明清楚标注；手动考勤仍同步                 |
| 新 DB 回滚导致旧数据陈旧          | 中/高     | LegacyMirror + 发版前导出 + 回滚演练；接受镜像尽力而为             |
| 两个版本标签页同时写云端          | 中/高     | 发布窗口要求全部大屏更新；RMW/冲突；无服务端版本门禁只能缓解       |
| IndexedDB 配额/损坏               | 低/高     | 持久化授权、容量提示、导出、fail-closed、不自动删库                |
| 跨标签任务锁失效                  | 低/中     | task-scoped Web Lock + IDB 租约 fallback；最坏重复一次幂等 RMW     |
| 请求边界再次被破坏                | 中/中     | 架构守卫 + 负向测试 + AGENTS 更新                                  |
| 自有 v2 被误当成本次依赖          | 低/高     | 文档与实现门禁；v2 目录/端点不进入 v1 调用链                       |

### 15.1 回滚步骤

1. 停止发新版本，保留当前线上静态产物。
2. 用上一版本 artifact 回滚部署；不回滚云端数据。
3. 让用户导出当前数据（设置页导出）；如旧版本能打开旧库，先确认 LegacyMirror 已同步。
4. 若旧版本读取本地库失败：不要执行 `indexedDB.deleteDatabase`；先导出新库、清除旧版本 Service Worker 缓存、再按预案恢复。
5. 回滚后第一轮只读验证：不自动全量 POST；先拉云端、显示冲突，不允许旧 `mergeData` 直接覆盖。
6. 记录回滚原因、版本、云数据差异；修复后重新走 §13。

### 15.2 发版前数据保护

- 升级前提示用户导出 `.csb`/JSON 备份；不得强制。
- 进入 P2 前保留旧 DB；P6 前不得清空旧 DB。
- 升级取消/失败时不得删除 `upgradeCursor`、已下载文档和旧库；只允许重试或导出。
- 回滚后再升级必须强制一次全量审计；`upgradeCompletedAt` 不能当作“云端自回滚后仍未变化”的证据。
- 取消/失败时不得删除 outbox；只标记 `paused`。
- 任何“清理本地数据”按钮必须二次确认、导出、明确范围；不能使用无路径限定的批量删除命令。

---

## 16. 附录

### 16.1 关键文件证据索引

| 事实                                | 路径与行                                                                                                     |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Axios 隐式重试/限流/日志            | `apps/web/src/axios/axios.js:27-132`                                                                         |
| 固定心跳使用 `_info`                | `apps/web/src/App.vue:67-88`、`apps/web/src/utils/networkStatus.js:80-113,253-260`                           |
| 主备轮换与探针                      | `apps/web/src/utils/serverRotation.js:10-13,72-140`                                                          |
| 双模式读取同时等待本地/云端         | `apps/web/src/utils/dataProvider.js:318-437`                                                                 |
| 写入同步等待云端 + 失败判离线       | `apps/web/src/utils/dataProvider.js:439-603`                                                                 |
| 后台三阶段/`_keys`                  | `apps/web/src/utils/backgroundSync.js:123-276`                                                               |
| 定时自动刷新                        | `apps/web/src/composables/useAutoRefresh.js:45-51`                                                           |
| Socket 事件全量刷新                 | `apps/web/src/composables/useRealtimeChannel.js:76-139`                                                      |
| 编辑前刷新                          | `apps/web/src/pages/index.vue:1410-1417`                                                                     |
| 首屏初始化网络链                    | `apps/web/src/pages/index.vue:1084-1131,1133-1267`                                                           |
| `_token` 多处直连                   | `useTokenDisplay.js:91`、`StudentNameManager.vue:158`、`HomeworkGrid.vue:393`、`ReadOnlyTokenWarning.vue:82` |
| token 出现在 URL                    | `apps/web/src/utils/dataProvider.js:695-697`                                                                 |
| SW 跨域 catch-all                   | `apps/web/src/sw.js:158-174`                                                                                 |
| 旧默认坏站                          | `packages/shared/constants.js:1`、`.github/workflows/ci.yml:54`、`deploy.yml:37`、`store-pwa.yml:36`         |
| 官方 KV 端点/限流                   | `apps/server/routes/kv-token.js`、`apps/server/middleware/rateLimiter.js`                                    |
| `_keys.total_rows` 语义             | `apps/server/routes/kv-token.js:144-172`                                                                     |
| `POST` 广播 / `_batchimport` 不广播 | `apps/server/routes/kv-token.js:266-369`                                                                     |
| Socket 事件历史仅内存               | `apps/server/utils/socket.js:38-40,155-184,463-490`                                                          |
| 广播 `senderId='realtime'`          | `apps/server/utils/socket.js:385-414`                                                                        |
| 旧测试基线                          | `pnpm --filter @classworks/web run test`：11 files / 88 tests passed（2026-11-08）                           |

### 16.2 官方资料

- TanStack Query Vue, Important Defaults：默认 stale、窗口/重连自动 refetch、默认 3 次重试、`gcTime`。https://tanstack.com/query/latest/docs/framework/vue/guides/important-defaults
- TanStack Query Vue, Network Mode：`online/always/offlineFirst` 与 paused 语义。https://tanstack.com/query/latest/docs/framework/vue/guides/network-mode
- TanStack Query Vue, Query Cancellation：`AbortSignal` 与取消语义。https://tanstack.com/query/latest/docs/framework/vue/guides/query-cancellation
- Pinia Colada Queries：查询去重、缓存、`refresh/refetch`，以及“queries 用于读、mutations 用于写”的边界。https://pinia-colada.esm.dev/guide/queries.html
- Socket.IO Delivery Guarantees：默认至多一次；需要应用层事件 ID/持久化/offset 才能补齐。https://socket.io/docs/v4/delivery-guarantees
- MDN Web Locks API：同源跨标签页互斥与 leader election。https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API
- MDN Background Synchronization API：非 Baseline，触发时机不可控，不能作为关键写入保障。https://developer.mozilla.org/en-US/docs/Web/API/Background_Synchronization_API
- MDN IndexedDB Using：事务与事件循环生命周期，事务中不能等待无关异步。https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API/Using_IndexedDB
- MDN AbortSignal.timeout / any。https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout

### 16.3 仍需在浏览器中实测的项

- 线上旧 SW 是否仍在控制页面；新 SW 激活后 API 缓存是否已清除。
- 生产 CORS 预检是否因无 `Access-Control-Max-Age` 每次重发；只做计数，不据此设计正确性。
- 旧客户端在滚动升级窗口内实际抹掉 `_schema`/`_meta` 的频率。
- 1000+ keys 时全量升级的耗时、失败率、429 频率、断点续跑成功率。
- 升级向导在目标机型上的内存/配额表现，以及关闭页面后 cursor 的持久性。
- 大屏浏览器对 `visibilitychange`、Web Locks、`BroadcastChannel` 的实际行为。
- Chrome/Edge/WebView 目标机型上 IndexedDB 事务 P95 与配额。

这些项不能因为没有实测就写成“已保证”；它们是发版门槛，不是设计假设。

### 16.4 批准与执行边界

本文不执行任何代码修改。真正实施时，以下事项按 `apps/web/AGENTS.md` 必须先获得用户同意：

- 修改 `package.json` 依赖或 scripts；
- 修改 `vite.config.mjs` / `src/sw.js` / `src/router/index.js` / 主题配置；
- 删除任何 `src/` 文件；
- 修改 `dataProvider.js` 或 provider；
- 修改 `.github/workflows/**`、根 lint/format 配置、`packages/shared` 常量；
- 批量修改 import 或重写 ≥10 个文件；
- 安装新增 npm 包（含 devDependency）；
- 执行 `git reset`、`git checkout`、`git clean`。

建议的实施起点是 P0 + FakeTransport + 请求计数测试，不先安装新运行时依赖；这样可以在不扩大抽象的前提下验证收益。
