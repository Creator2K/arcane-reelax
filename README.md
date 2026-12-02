# 奥术摸鱼大师 · Arcane Reelax

一款以海洋、鱼获与装备养成为核心的网页钓鱼游戏。

> 本仓库基于上游 [Creator2K/arcane-reelax](https://github.com/Creator2K/arcane-reelax) 维护，包含多项并发安全修复、玩法增强与自托管部署优化。

## 游戏内容

- 自动逐杆钓鱼、在线与离线收益、天气变化和 17 张水域地图
- 1122 种鱼获、九级稀有度、图鉴、专精目标、成就与称号
- 鱼竿、鱼饵、装备、背包、商店、道具市场、鱼类市场和以物易物
- 属性分配、转生、永久天赋、魔法石培养与装备工坊
- 每日任务、每日签到、签到榜、个人赛、公会赛和周赛商店
- 组队船、公会、世界首领、渊潮围猎、灯塔祈愿与神器收藏
- 注册登录、邮箱验证、密码找回、个人资料与展示柜
- 完整管理后台，可管理玩家、游戏内容、市场、公告、站点参数、邮件和审计记录

## 本分支主要改动

- **并发与数据一致性修复**：新增玩家级事务锁（`playerLock`）、唯一运行约束与幂等校验（迁移 `0014_player_locks_and_idempotency.sql`），修复钓鱼重复结算、切图状态同步、任务/成就/献祭/CDK 并发问题。
- **玩法与运营功能扩展**：新增机器人模拟、官方鱼获回购、稀有鱼保底、QQ 白名单、魔法石独立服务、赛事计分与管理后台扩展页面。
- **自托管部署增强**：支持 `HOST`、`COOKIE_SECURE`、`LOG_LEVEL` 环境变量，并附带数据库备份脚本与纯 HTTP 内网兜底补丁脚本（`bin/`）。

## 环境要求

- Node.js 20+ 与 npm
- PostgreSQL 16+（本地开发可使用仓库自带的 `docker-compose.yml` 一键启动）

## 本地开发运行

1. **创建配置文件**

```bash
cp .env.example .env
```

按需修改 `.env` 中的 `DATABASE_URL`、`ADMIN_PASSWORD`、`ADMIN_SESSION_SECRET`（如需自动创建测试账号，可填写 `TEST_USER_EMAIL` 和 `TEST_USER_PASSWORD`，开发环境默认邮箱验证码为 `123456`）。

2. **启动 PostgreSQL（仅限本地开发）**

```bash
docker compose up -d
```

> `docker-compose.yml` 仅用于本地开发启动 PostgreSQL（默认账号密码 `reelax` / `reelax_dev`），未打包 Node 应用本身。生产环境请使用独立数据库与强密码。

3. **安装依赖、执行迁移并启动**

```bash
npm install
npm run db:migrate -w server
npm run seed
npm run dev
```

启动后可访问：

- 游戏：<http://localhost:3000>
- 管理后台：<http://localhost:3000/admin>
- 运行状态：<http://localhost:3000/api/health>

## 生产环境部署

1. **准备 `.env`**

配置独立强密码与生产参数：

```env
DATABASE_URL=postgres://reelax:<强密码>@127.0.0.1:5432/reelax
HOST=127.0.0.1
PORT=3000
NODE_ENV=production
LOG_LEVEL=warn

ADMIN_USERNAME=admin
ADMIN_PASSWORD=<安全管理员密码>
ADMIN_SESSION_SECRET=<至少32位随机密钥>
FRONTEND_ORIGIN=https://your-domain.example.com
```

2. **安装、迁移、构建并启动**

```bash
npm install
npm run db:migrate -w server
npm run seed          # 仅首次部署初始化基础数据时执行
npm run build
npm start
```

建议使用 `systemd` 或 `PM2` 守护进程，并在前置 Nginx / Caddy / Nginx Proxy Manager 中配置 HTTPS 反向代理。

3. **纯 HTTP 内网部署注意事项（无 HTTPS 时）**

- 在 `.env` 中设置 `COOKIE_SECURE=false`（否则浏览器在非 HTTPS 下不会回传会话 Cookie，导致登录失效）。
- 浏览器在纯 HTTP 非安全上下文中不提供 `crypto.randomUUID()`，每次 `npm run build` 后需执行兜底补丁：

```bash
python3 bin/patch-insecure-context.py
```

- 启用 HTTPS 后，请将 `COOKIE_SECURE` 改回 `true`（或删除该项），并正确设置 `FRONTEND_ORIGIN`。

4. **数据库备份（可选）**

```bash
bash bin/backup.sh
```

默认读取仓库根目录的 `.env` 并备份到 `/var/backups/reelax`（保留 14 天），可通过 `REELAX_ENV_FILE`、`REELAX_BACKUP_DIR`、`REELAX_BACKUP_KEEP_DAYS` 环境变量覆盖。

## 管理后台

管理后台包含：

- 玩家查询、资源发放、等级调整、改名、封禁和密码重置
- 鱼种、地图、公告、天气、全局增益和排行榜管理
- 市场订单、社交数据和运营数据查看
- 游戏名称、QQ 群、客服邮箱、备案信息、注册策略、白名单和 SMTP 邮件配置
- 管理操作审计

SMTP 配置完成后，注册验证、邮箱验证和密码找回会直接发送邮件。

## 检查与测试

```bash
npm test
npm run audit:ui
```

检查内容包括后端单元测试、游戏素材完整性、前端恢复产物校验、页面路由、主要交互与接口异常。

## 版权说明

项目中的游戏名称、品牌、美术素材与玩法内容归原作者所有。公开代码仅用于项目展示、交流与继续维护。
