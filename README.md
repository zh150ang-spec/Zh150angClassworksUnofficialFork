# zh150ang-spec 的 Classworks 非官方 Fork

> 本仓库是
> [Classworks](https://github.com/Moonrend/Classworks)
> 的一个
> **非官方 Fork**
> （作者自用 + 校内分发）。

![AGPL-3.0](https://img.shields.io/github/license/Moonrend/Classworks?style=flat-square)

![Classworks](./apps/web/images/banner.png)

Classworks 是一个适用于班级大屏的作业板小工具。本 Fork 以自用为主，目前保留了原项目除噪音监测以外的所有常用官方功能，并使用较新的依赖栈做了一些面向自用的微更新。

## 关于本 Fork

本项目**为自用使用**（因需在校内分发，故开源）。现阶段的主要工作是：让项目内容更安全稳定、成为一个规范的 GitHub Fork，并适配我修改自用代码的流程。

> 如果你需要的是官方稳定版本，请使用上游
> [Classworks](https://github.com/Moonrend/Classworks)
> ；本 Fork 不代表官方行为，也不对上游负责。

## 项目结构

本仓库是 **pnpm monorepo**，包含以下应用和共享包：

| 包名                    | 路径              | 说明                                      |
| ----------------------- | ----------------- | ----------------------------------------- |
| `@classworks/web`       | `apps/web`        | 作业板 PWA（Vue 3 + Vuetify 4）           |
| `@classworks/server`    | `apps/server`     | KV 后端（Express 5 + Prisma + Socket.IO） |
| `@classworks/dashboard` | `apps/dashboard`  | 管理面板（Vue 3 + Tailwind 4）            |
| `@classworks/shared`    | `packages/shared` | 共享常量（请求头、服务器地址）            |

## 主要改动

### **注：本 Fork 维护质量较差。**

针对自用体验提升的修改：

1. 不合规范地优化大量文案和界面细节；

2. 不稳定的双数据库实现；

3. 几个更适合公有使用的小细节；

4. 重新设计的设置界面；

5. 作业本功能；

6. 未彻底统一的通知渠道和其他一些架构；

7. 其他各类个人向优化。

## 快速开始

### 环境准备

- Node.js 26+（当前 LTS）

- pnpm 12+

### 安装步骤

```
# 克隆本仓库（如需官方版本，克隆上游 Moonrend/Classworks！）
git clone https://github.com/zh150ang-spec/Zh150angClassworksUnofficialFork.git
cd Classworks

# 安装依赖
pnpm install

# 启动所有开发服务器
pnpm run dev

# 或启动单个应用
pnpm run dev:web          # 作业板 PWA (localhost:3031)
pnpm run dev:server       # KV 后端 (localhost:3000)
pnpm run dev:dashboard    # 管理面板

# 构建生产版本
pnpm run build

# 代码检查
pnpm run lint
pnpm run format:check
```

### 后端配置

`apps/server` 需要 PostgreSQL 数据库。仓库提供的模板为 `apps/server/.env.oauth.example`（只含 OAuth 变量），复制后需自行补齐数据库配置：

```
cp apps/server/.env.oauth.example apps/server/.env
# 编辑 .env，补充 DATABASE_URL 等（OAuth 变量见该模板注释）
```

### Docker 部署

```
docker build -f apps/server/Dockerfile -t classworks .
docker run -p 3000:3000 -e DATABASE_URL=your_db_url classworks
```

## 致谢

感谢原仓库开源、原项目主要开发者 [Sunwuyan](https://github.com/Sunwuyuan)，以及所有参与 Classworks 项目的贡献者。没有他们保持项目开源和完成主要功能实现，该 Fork 不会存在。

## 开源协议

本 Fork 遵循上游 [AGPL-3.0 许可证](LICENSE)。

Copyright (C) 2020-2026 Sunwuyuan and contributors.
