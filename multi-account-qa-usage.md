# Codex / OpenCode 双账号使用与运维手册

本文是本项目两个新增隔离账号的权威映射。使用者应先按完整邮箱选择账号，再使用对应的邮箱前缀、容器和端口；不要根据端口顺序、启动时间或密钥前缀猜测账号。

最后验证日期：2026-08-14。验证范围包括两个账号的模型目录、Codex 和 OpenCode 默认模型真实调用、API 健康检查、认证隔离以及默认资源未受影响。

## 1. 先确定使用哪个账号

| 完整登录邮箱 | 命令与资源前缀 | Codex | OpenCode |
| --- | --- | --- | --- |
| `account-a@example.com` | `account-a` | OpenAI Codex；已验证模型 `gpt-5.6-sol`；API `127.0.0.1:18010` | OpenCode Go；已验证模型 `opencode-go/qwen3.7-plus`；API `127.0.0.1:18012` |
| `account-b@example.com` | `account-b` | OpenAI Codex；已验证模型 `gpt-5.6-sol`；API `127.0.0.1:18011` | OpenCode Go；已验证模型 `opencode-go/qwen3.7-plus`；API `127.0.0.1:18013` |

必须遵守以下映射规则：

- 前缀 `account-a` 下的 Codex 和 OpenCode 都属于 `account-a@example.com`。
- 前缀 `account-b` 下的 Codex 和 OpenCode 都属于 `account-b@example.com`。
- `codex-qa`、`codex-qa-api`、默认 OpenCode `14096` 等历史默认资源不属于上表，本文不声明其登录邮箱；不要把默认资源当成其中任一账号。
- 本地认证文件不一定包含可读邮箱。邮箱归属以本表和登录时选择的账号为准，不能从 provider 名称或 key 前缀推断。

## 2. 两个账号、两个渠道的模型清单

以下清单来自 2026-08-14 对四个账号专属 API 的认证查询。两个 Codex 账号各返回 6 个目录可见模型，两个 OpenCode Go 账号各返回 18 个目录可见模型；同一渠道的两个账号当前清单一致。

“目录可见”表示模型出现在该账号通道的 `/v1/models` 返回值中，不等于本文已经逐一完成真实推理，也不保证服务商以后不调整权限、额度或模型名称。当前逐账号完成真实短文本请求的默认模型只有：

- Codex：`gpt-5.6-sol`；
- OpenCode Go：`opencode-go/qwen3.7-plus`。

### 2.1 Codex 模型

| 模型 ID | `account-a@example.com` | `account-b@example.com` | 说明 |
| --- | --- | --- | --- |
| `gpt-5.6-sol` | 目录可见、已实测 | 目录可见、已实测 | 当前默认模型 |
| `gpt-5.6-terra` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `gpt-5.6-luna` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `gpt-5.5` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `gpt-5.4` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `gpt-5.4-mini` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |

请求时直接把 API 示例中的 `model` 改成上表的完整模型 ID。别名 `codex` 会映射到当前默认模型 `gpt-5.6-sol`，交接和审计场景建议仍写完整模型 ID。

### 2.2 OpenCode Go 模型

下表只统计 provider ID 为 `opencode-go` 的模型；其他 provider 即使出现在 OpenCode 的全局目录中，也不属于本项目这两条 OpenCode Go 通道的清单。

| 模型 ID | `account-a@example.com` | `account-b@example.com` | 说明 |
| --- | --- | --- | --- |
| `opencode-go/deepseek-v4-flash` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `opencode-go/deepseek-v4-pro` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `opencode-go/glm-5.1` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `opencode-go/glm-5.2` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `opencode-go/gpt-5.6-luna` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `opencode-go/grok-4.5` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `opencode-go/hy3` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `opencode-go/kimi-k2.6` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `opencode-go/kimi-k2.7-code` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `opencode-go/kimi-k3` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `opencode-go/mimo-v2.5` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `opencode-go/mimo-v2.5-pro` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `opencode-go/minimax-m2.7` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `opencode-go/minimax-m3` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `opencode-go/qwen3.6-plus` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `opencode-go/qwen3.7-max` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |
| `opencode-go/qwen3.7-plus` | 目录可见、已实测 | 目录可见、已实测 | 当前默认模型 |
| `opencode-go/qwen3.8-max` | 目录可见 | 目录可见 | 未在本次文档更新中逐一推理 |

OpenCode 请求必须使用 `opencode-go/<模型名>` 的完整形式，不能省略 provider 前缀。

### 2.3 以后如何安全刷新清单

先启动两个账号，再执行以下命令。命令只输出模型 ID；gateway key 只暂存在当前 shell 变量中。不要在启用了 `set -x` 的终端里运行，也不要把变量或 Authorization header 写入日志。

```bash
cd /path/to/isolated-ai-cli-gateway
./qa-account-lanes.sh start account-a
./qa-account-lanes.sh start account-b

for account_prefix in account-a account-b; do
  case "$account_prefix" in
    account-a) codex_port=18010; opencode_port=18012 ;;
    account-b) codex_port=18011; opencode_port=18013 ;;
  esac

  codex_gateway_key="$(./qa-account-lanes.sh codex-api-key "$account_prefix")"
  opencode_gateway_key="$(./qa-account-lanes.sh opencode-api-key "$account_prefix")"

  printf '\n%s Codex models:\n' "$account_prefix"
  curl -fsS "http://127.0.0.1:${codex_port}/v1/models" \
    -H "Authorization: Bearer $codex_gateway_key" \
    | jq -r '.data[].id'

  printf '%s OpenCode Go models:\n' "$account_prefix"
  curl -fsS "http://127.0.0.1:${opencode_port}/v1/models" \
    -H "Authorization: Bearer $opencode_gateway_key" \
    | jq -r '.data[].id | select(startswith("opencode-go/"))'
done

unset codex_gateway_key opencode_gateway_key
```

模型清单变化时，应同时更新本节的验证日期、账号矩阵、默认/实测标记、README 摘要和 `qa-account-lanes.sh help`。

## 3. 五分钟快速使用

进入项目并查看状态：

```bash
cd /path/to/isolated-ai-cli-gateway
./qa-account-lanes.sh status
```

按邮箱选择命令：

```bash
# 使用 account-a@example.com
./qa-account-lanes.sh start account-a

# 使用 account-b@example.com
./qa-account-lanes.sh start account-b
```

查看脚本内置账号映射和端口：

```bash
./qa-account-lanes.sh help
```

停止某个账号只会停止该账号的新增资源，不会删除认证：

```bash
./qa-account-lanes.sh stop account-a
./qa-account-lanes.sh stop account-b
```

## 4. 完整资源清单

| 邮箱 | Codex 认证卷 | Codex CLI 容器 | Codex API 容器 | OpenCode 原生后端 | OpenCode API 容器 |
| --- | --- | --- | --- | --- | --- |
| `account-a@example.com` | `codex-qa-auth-account-a` | `codex-qa-account-a` | `codex-qa-api-account-a` / `18010` | `14097` | `opencode-qa-api-account-a` / `18012` |
| `account-b@example.com` | `codex-qa-auth-account-b` | `codex-qa-account-b` | `codex-qa-api-account-b` / `18011` | `14098` | `opencode-qa-api-account-b` / `18013` |

Codex 外层 API key 分别保存在以下 Docker volumes：

```text
codex-qa-api-key-account-a
codex-qa-api-key-account-b
```

OpenCode 的认证、数据库、缓存、日志和运行文件分别位于：

```text
~/.local/share/codex-qa/account-lanes/account-a/opencode
~/.local/share/codex-qa/account-lanes/account-b/opencode
```

OpenCode 原生后端由以下用户级 `launchd` jobs 保持运行：

```text
com.codexqa.codex-qa.opencode-account-a
com.codexqa.codex-qa.opencode-account-b
```

新增容器使用 `codex-qa.account-prefix` 和 `codex-qa.account-role` 标签。账号凭据、网关 key、HOME/XDG、数据库、缓存、日志、容器名和端口互不共享；Docker 镜像以及机器的 CPU、内存和网络仍然共享。

## 5. 两套服务具体是什么

### 5.1 Codex

Codex 使用 OpenAI Codex 的设备登录认证：

- 认证源：对应邮箱的浏览器设备登录；
- 认证存储：账号专属 Docker volume 中的 `auth.json`；
- 运行方式：只读容器根文件系统，认证以只读 volume 挂载并复制到容器 tmpfs；
- CLI：`codex-qa-<邮箱前缀>`；
- OpenAI 兼容 API：`codex-qa-api-<邮箱前缀>`；
- 默认且已验证模型：`gpt-5.6-sol`；完整目录见第 2.1 节。

### 5.2 OpenCode

OpenCode 使用 OpenCode Go provider：

- 认证源：对应邮箱在 OpenCode Go 后台生成的 API key；
- 认证存储：账号专属 XDG data 目录；
- 原生后端：Mac 上独立的密码保护 OpenCode headless server；
- Docker API：只代理到对应原生后端，镜像内不保存 provider key；
- 默认且已验证模型：`opencode-go/qwen3.7-plus`；完整目录见第 2.2 节。

OpenCode 进程通过清空后的白名单环境启动，不继承默认 HOME、默认 XDG 目录或宿主 shell 中的 provider API key。

## 6. 日常操作

启动一个账号的 Codex 与 OpenCode：

```bash
./qa-account-lanes.sh start account-a
./qa-account-lanes.sh start account-b
```

只启动一种服务：

```bash
./qa-account-lanes.sh codex-start account-a
./qa-account-lanes.sh opencode-start account-a
./qa-account-lanes.sh codex-start account-b
./qa-account-lanes.sh opencode-start account-b
```

查看非敏感状态：

```bash
./qa-account-lanes.sh status
./qa-account-lanes.sh status account-a
./qa-account-lanes.sh status account-b
```

直接进入 Codex CLI：

```bash
# account-a@example.com
docker exec -it codex-qa-account-a codex --sandbox read-only

# account-b@example.com
docker exec -it codex-qa-account-b codex --sandbox read-only
```

## 7. API 调用

不要直接打印 key。只把 key 读取到当前 shell 变量中，并在终端会话结束后清除变量。

### 7.1 `account-a@example.com`

```bash
CODEX_ACCOUNT_A_KEY="$(./qa-account-lanes.sh codex-api-key account-a)"
OPENCODE_ACCOUNT_A_KEY="$(./qa-account-lanes.sh opencode-api-key account-a)"

curl http://127.0.0.1:18010/v1/responses \
  -H "Authorization: Bearer $CODEX_ACCOUNT_A_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-5.6-sol","input":"只回复 hello"}'

curl http://127.0.0.1:18012/v1/responses \
  -H "Authorization: Bearer $OPENCODE_ACCOUNT_A_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"opencode-go/qwen3.7-plus","input":"只回复 hello"}'

unset CODEX_ACCOUNT_A_KEY OPENCODE_ACCOUNT_A_KEY
```

### 7.2 `account-b@example.com`

```bash
CODEX_ACCOUNT_B_KEY="$(./qa-account-lanes.sh codex-api-key account-b)"
OPENCODE_ACCOUNT_B_KEY="$(./qa-account-lanes.sh opencode-api-key account-b)"

curl http://127.0.0.1:18011/v1/responses \
  -H "Authorization: Bearer $CODEX_ACCOUNT_B_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-5.6-sol","input":"只回复 hello"}'

curl http://127.0.0.1:18013/v1/responses \
  -H "Authorization: Bearer $OPENCODE_ACCOUNT_B_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"opencode-go/qwen3.7-plus","input":"只回复 hello"}'

unset CODEX_ACCOUNT_B_KEY OPENCODE_ACCOUNT_B_KEY
```

OpenCode runner 也必须选择对应账号的私有 env 文件：

```bash
# 下例使用 account-a@example.com
printf 'hello\n' \
| docker run --rm -i \
    --read-only \
    --tmpfs /tmp:rw,nosuid,nodev,size=64m \
    --env-file "$(./qa-account-lanes.sh opencode-env account-a)" \
    opencode-qa:runner \
    '简短回答。'
```

## 8. 首次登录与密钥轮换

新环境初始化：

```bash
./qa-account-lanes.sh init all
```

Codex 使用浏览器设备码登录。浏览器中必须选择与命令注释一致的完整邮箱：

```bash
# 浏览器选择 account-a@example.com
./qa-account-lanes.sh codex-login account-a

# 浏览器选择 account-b@example.com
./qa-account-lanes.sh codex-login account-b
```

OpenCode Go 使用对应邮箱生成的 API key：

```bash
# 粘贴由 account-a@example.com 账号生成的 key
./qa-account-lanes.sh opencode-login account-a

# 粘贴由 account-b@example.com 账号生成的 key
./qa-account-lanes.sh opencode-login account-b
```

OpenCode key 轮换：

```bash
./qa-account-lanes.sh opencode-relogin account-a
./qa-account-lanes.sh opencode-relogin account-b
```

轮换成功后只会重启目标账号的 OpenCode 原生后端。普通 `opencode-login` 在已有认证时会拒绝覆盖。Codex 现有认证也不会被 `codex-login` 覆盖；如需更换 Codex 登录邮箱，应由维护者先备份并迁移对应认证 volume，不能直接删除或手工覆盖。

## 9. 验证与排障

### 9.1 健康检查

```bash
for port in 18010 18011 18012 18013; do
  curl -fsS "http://127.0.0.1:${port}/healthz" >/dev/null \
    && echo "${port} healthy"
done
```

健康端口对应关系：

- `18010`：`account-a@example.com` 的 Codex；
- `18011`：`account-b@example.com` 的 Codex；
- `18012`：`account-a@example.com` 的 OpenCode；
- `18013`：`account-b@example.com` 的 OpenCode。

健康检查只证明网关和后端可达，不证明上游账号额度或模型推理一定成功。交付前应再调用 `/v1/responses` 做一次短文本真实请求。

### 9.2 常见问题

状态显示 `not logged in`：运行对应邮箱前缀的登录命令，不要借用另一个账号的认证文件。

API 健康但推理失败：先确认请求端口、模型名和 key 都来自同一个邮箱前缀，再检查容器日志；OpenCode 还应检查对应账号私有目录下的 `runtime/opencode.log`。

端口被占用：

```bash
lsof -nP -iTCP:14097 -sTCP:LISTEN
lsof -nP -iTCP:14098 -sTCP:LISTEN
lsof -nP -iTCP:18010 -sTCP:LISTEN
lsof -nP -iTCP:18011 -sTCP:LISTEN
lsof -nP -iTCP:18012 -sTCP:LISTEN
lsof -nP -iTCP:18013 -sTCP:LISTEN
```

怀疑账号对应错误：立即停止受影响的邮箱前缀，保留现场，不要输出 `auth.json`、`docker.env`、server password 或任何 API key；由维护者结合登录过程和服务商后台重新核对。

## 10. 安全与交接检查表

- 命令、容器名和端口必须先按完整邮箱查本页映射。
- 不把两个账号的认证 volume、OpenCode 私有目录或 env 文件交叉挂载。
- 不把 `*-api-key` 命令输出、`auth.json`、`docker.env`、server password 写入文档、聊天、日志或镜像。
- 不修改、重建或删除历史默认容器和默认 volumes。
- 修改账号、端口、模型或资源名后，同步更新本页、`qa-account-lanes.sh help` 和 README。
- 交付前运行 `./qa-account-lanes.sh status`、四个 `/healthz`，并分别完成一次真实 Codex/OpenCode 请求。
