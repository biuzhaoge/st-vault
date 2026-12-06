# 生产镜像体积分析与优化（2026-12-05）

## 结论

生产镜像由 **531,273,881 B（531 MB）降到 470,677,429 B（471 MB）**，减少 **60,596,452 B（约 60.6 MB，-11.4%）**；容器根文件系统从 381,652 KiB 降到 332,072 KiB（约 -48.4 MiB）。UI 产物哈希仍为 `index-Bs0iy1FW.js`，生产入口、就绪检查、未授权 API 行为与优化前一致。

## 代码组织与构建链路

- monorepo 三个 workspace：`apps/server`（Fastify/PostgreSQL/采集归档）、`apps/ui`（React/Vite）、`packages/api-schema`（zod 契约）。生产进程只加载服务端与契约包；UI 由 Vite 编成静态资源。
- `scripts/build-release.mjs` 用 `tsc` 输出 server/api-schema 的 JS，用 Vite 输出 UI 静态资源，并把开发态 `metadata-worker.mjs` 替换为只导入编译 JS 的启动器；因此运行时不需要 TypeScript/tsx。
- `deploy/Dockerfile` 分出 `docs-check`、`build`、`production-deps`、`runtime`，另有 `postgres-assets`、`media-build`、`qa` 等阶段。运行时是 `debian:bookworm-slim` + 复制进来的 Node/PostgreSQL/FFmpeg 三类精简二进制，不继承构建工具链。
- 优化前镜像分层（可用 `docker history` 复核）：Debian 85.3 MB + apt 依赖 53.3 MB + PostgreSQL 资产 29.4 MB + Node 127 MB + FFmpeg 29 MB + node_modules 65.6 MB（三次 COPY）+ 应用构建 3 MB，叠加层元数据后为 531 MB。

## 结构性成因与优化建议

| 优先级 | 成因                                                                                                              | 预期收益            | 风险                                                                   | 改动成本                                    | 验证方式                                              | 状态                 |
| ------ | ----------------------------------------------------------------------------------------------------------------- | ------------------- | ---------------------------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------- | -------------------- |
| P0     | UI 依赖按包边界声明为 `dependencies`，但已由 Vite 编入静态产物，运行时不需要 react/hls.js/i18next/@date-fns/tz 等 | 约 20 MB            | 低：构建阶段仍安装 devDependencies                                     | 低：四个 package.json 字段归类 + 锁文件更新 | `check:full` 的类型/测试/构建；生产镜像接口冒烟       | 已执行               |
| P0     | scoped `npm ci --omit=dev` 仍把 TypeScript（23 MB）留在生产 node_modules；编译产物只用 JS                         | 约 23 MB            | 低：dev 工具不参与运行时                                               | 低：改为根工作区单次安装                    | 同上；确认 `/app/node_modules` 无 typescript          | 已执行               |
| P0     | zod 在 server 与 api-schema 各落地一份（8.2 MB × 2），Dockerfile 再分三次 COPY node_modules                       | 约 8 MB + 层开销    | 低：锁文件去重不改变版本                                               | 中：`npm dedupe` 与 Dockerfile 收敛         | 锁文件逐版本比对；镜像层体积对比                      | 已执行               |
| P0     | Node 官方二进制 126.9 MB 含调试/本地符号；FFmpeg 构建脚本已 strip，Node 缺少统一裁剪阶段                          | 18.2 MB             | 中：本地符号不再可用于原生崩溃分析；需确认无原生插件依赖               | 低：复用 `media-build-tools` 已有 binutils  | `node --version`、完整测试、服务启动、浏览器场景      | 已执行               |
| P1     | FFmpeg 随包源码 `source.tar.gz`（14 MB）与 `config.log`（424 KB）                                                 | 约 14 MB            | 高：这是 LGPL 源码交付与安全回补审计证据，删除会影响合规与既有审计结论 | 低                                          | 法律/合规确认 + `docs/audit/dependencies.md` 全量复审 | 保留，不执行         |
| P2     | PostgreSQL 动态库链（libldap/krb5/pam/icu/systemd 等，apt 层 53.3 MB）                                            | 需实测，可能 20 MB+ | 高：`postgres` 直接链接这些库，删包需重编译 PG 并重验认证路径          | 高                                          | 跨架构构建 + 数据库全量用例                           | 不建议在当前范围执行 |
| P2     | 编译产物里包含契约包的测试 JS、FFmpeg 文档示例等长尾文件                                                          | < 2 MB              | 低                                                                     | 中：需改 tsconfig 与构建脚本并重验          | `check:full`                                          | 收益不足，未执行     |

统一设计思路：**按构建时/运行时职责归类依赖，而不是按 workspace 边界；只保留一个生产 node_modules；基础二进制统一由构建阶段裁剪后 COPY，运行时不继承工具链；锁文件是依赖落地的单一事实来源。**

## 本次改动

- `apps/ui/package.json`：UI 的 React/Vite 相关包从 `dependencies` 移到 `devDependencies`。
- `package-lock.json`：重新生成并 `npm dedupe`，zod 提升到根，移除嵌套重复副本；逐版本比对确认无包版本变化，只是落地位置变化。
- `deploy/Dockerfile`：
  - 新增 `node-strip` 阶段，复用 `media-build-tools` 的 binutils 对 Node 执行 `strip --strip-all`；`postgres-system` 改为复制裁剪后的 Node。
  - `production-deps` 改为根工作区单次 `npm ci --omit=dev --ignore-scripts`；`runtime` 只复制一个 `/work/node_modules/`。
- `docs/ARCHITECTURE.md`、`docs/ARCHITECTURE.en.md`、`docs/audit/dependencies.md`：同步构建时/运行时依赖边界说明，并标注依赖审计表为改动前的快照。

## 验证记录

- `docker build --target qa`：成功；`npm run check:full` 的格式、lint、仓库边界、类型、单测（工具 28/28、服务端与 UI 测试）、发布构建全部通过。
- 浏览器完整组在 `live-snapshot-follow` 场景出现 `page.waitForRequest('/api/playback')` 30 秒超时；使用**改动前**的 `st-vault:release-038-qa` 单独重跑同一场景，出现完全相同的失败，确认是既有问题，非本次改动引入。
- 核心浏览器冒烟组 `onboarding`、`global-recording`、`timeline-navigation`、`snapshot-seek`、`deletion-receipt` 全部通过。
- 生产候选 `st-vault:slim-candidate`：5 秒内 healthy，`/`、`/health/ready` 200，`/api/me/favorites` 未授权 401，UI bundle 哈希 `index-Bs0iy1FW.js` 未变；Node v24.22.3、PostgreSQL 18.7、FFmpeg 5.1.10 均可执行。
