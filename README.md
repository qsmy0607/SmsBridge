# SmsBridge

OpenAI / Codex 接码工具。页面查询配置国家的报价与库存，确认后向 HeroSMS 购号，每隔约 5 秒查询验证码。

用户在首页输入邮箱检查接码资格。管理员在 `/admin` 使用 `SMSBRIDGE_ADMIN_USERNAME` 和 `SMSBRIDGE_ADMIN_PASSWORD` 登录，密码至少 12 个字符。添加邮箱时默认发放一次额度，也可以增加次数或停用邮箱。系统只检查白名单，不发送邮件。邮箱用于检查资格，订单凭据保存在发起接码的浏览器。

成功读到验证码才扣次数。等待短信和购号结果待核对的订单会预占一次。购号明确失败、取消成功，或到期后上游确认短信列表为空时，系统释放预占。

用户通过资格检查后可以选择 HeroSMS 目录中的短信服务和国家。现有环境变量中的服务代码和国家编号作为默认选项。目录在 SQLite 中缓存 6 小时，刷新失败时继续使用上一次同步的目录。同一服务和国家的报价缓存 30 秒，购号限价取用户确认的报价与服务器限价约束。

## 本地启动

1. 将 `.env.example` 复制为 `.env`。
2. 填写 HeroSMS API 密钥、服务代码、国家编号、价格上限及管理员账号密码。
3. 在项目根目录运行 `docker compose -f dev/docker-compose.yml up --build -d`，打开 [本地管理后台](http://127.0.0.1:8080/admin) 并输入管理员账号和密码。

修改本地配置后运行 `docker compose -f dev/docker-compose.yml up -d`。订单存放在 Docker 的 SQLite 数据卷中，默认端口仅绑定本机。`SMSBRIDGE_TOKEN` 是服务端 API 的可选令牌。

## 生产部署

将 `docker-compose.yml`、`deploy.sh` 和按 `.env.example` 填好的 `.env` 放在服务器的同一目录。已有部署把这两个文件放进原部署目录即可复用 SQLite 数据卷。生产配置默认使用 Docker Hub 的 `latest`。要固定版本，直接把 YAML 中 `image:` 的 `latest` 改为已发布的时间戳标签。

```bash
bash deploy.sh
```

首次部署和后续升级都运行该脚本。脚本拉取镜像、更新容器并等待 HTTP 健康检查通过。生产端口绑定服务器的 `127.0.0.1:18080`，使用 SSH 转发或同机反向代理访问。

## 发布

在 GitHub 仓库 `qsmy0607/SmsBridge` 的 **Settings → Secrets and variables → Actions** 中添加 `DOCKERHUB_TOKEN`，使用 Docker Hub 账号 `jitongyu0607` 具备镜像写权限的访问令牌。发布配置进入默认分支后，在 **Actions → Publish SmsBridge → Run workflow** 中选择要发布的分支并运行。

Git 标签和 Docker 镜像标签共用 14 位北京时间（UTC+8）时间戳，格式为 `YYYYMMDDHHmmss`。例如 Git 标签 `20261205091530` 对应 `jitongyu0607/smsbridge:20261205091530`。时间戳取工作流创建时间，同一次运行重试时继续使用原版本号。工作流先推送镜像，再推送指向该镜像源码提交的 Git 标签。

`main` 当前提交发布成功后，Docker Hub 的 `jitongyu0607/smsbridge:latest` 会指向同一个镜像。需要固定部署版本时，使用时间戳标签。

每次发布会创建同名 GitHub Release，列出相对上一个版本的提交并附上 Docker 镜像地址。为旧标签补建 Release 时，在 **Run workflow** 的 `existing_tag` 输入框填入旧时间戳。日常发布留空即可。

## Recharge 接入

由 Recharge 的后端发送 `Authorization: Bearer <SMSBRIDGE_TOKEN>`。

| 方法 | 路径 | 参数 |
| --- | --- | --- |
| GET | `/api/quote` | 使用服务端配置的国家与服务 |
| POST | `/api/orders` | JSON，包含 `externalId` 和数字 `maxPrice` |
| GET | `/api/orders/{externalId}` | 查询状态并按需刷新验证码 |
| POST | `/api/orders/{externalId}/finish` | 完成 |
| POST | `/api/orders/{externalId}/cancel` | 取消 |

同一个 `externalId` 重复提交会返回原订单。购号超时等情况下，订单可能进入 `purchase_unknown`。应在 HeroSMS 核对实际订单，再决定如何处理原订单。免费资格和支付由后续的 Recharge 接入实现。
