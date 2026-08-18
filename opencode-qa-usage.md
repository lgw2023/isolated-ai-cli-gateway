# OpenCode QA：宿主原生 OpenCode + 两个轻量 Docker 镜像

这套封装直接复用 Mac 上现有的 OpenCode：

```text
/Users/yourname/.opencode/bin/opencode
```

最终提供两个 Linux/ARM64 镜像：

| 镜像 | 用途 |
| --- | --- |
| `opencode-qa:runner` | 从 stdin 接收上下文，执行一次性、自动清理会话的 QA |
| `opencode-qa:api` | 暴露接近 OpenAI Responses API 与 Chat Completions API 的本机 HTTP 接口 |

两个镜像都不安装、不复制 OpenCode。OpenCode 进程始终运行在 Mac 上，因此自然使用当前 Mac 用户的默认配置、认证、插件、数据库和缓存。Docker 镜像只是调用端和协议转换层。

OpenAI 兼容 API 另外使用项目内的 `chat-sampler` primary agent。该 agent 把请求限定为无状态纯聊天、关闭工具，并禁止在用户没有明确要求时引入操作系统、工作区、终端或本地软件语境。它不会改写用户全局 OpenCode 配置。

## 1. 为什么不能把本机二进制直接挂进容器执行

当前文件是 Apple Silicon 原生程序：

```text
/Users/yourname/.opencode/bin/opencode: Mach-O 64-bit executable arm64
```

Docker Desktop 运行的是 Linux 容器。即使 CPU 同为 ARM64，Linux 也不能执行 macOS Mach-O 文件。因此本项目使用 OpenCode 官方 headless server 架构：Mac 原生进程提供 HTTP 后端，容器通过 `host.docker.internal` 调用它。

```text
Mac 原生 OpenCode 1.18.16
  - 使用本机 HOME 和默认 XDG 目录
  - 监听 127.0.0.1:4096
  - HTTP Basic Auth
              ^
              | host.docker.internal:4096
              |
  +-----------+-------------------+
  |                               |
opencode-qa:runner          opencode-qa:api
一次性 QA                   127.0.0.1:8001
                            OpenAI 兼容接口
```

官方资料：

- [OpenCode Server](https://opencode.ai/docs/server/)
- [OpenCode CLI](https://opencode.ai/docs/cli/)
- [Docker Desktop 的特殊 DNS 名称](https://docs.docker.com/desktop/features/networking/)

## 2. 与 Codex QA 的关键区别

`codex-qa` 的目标是把 Mac 的 Codex 状态完全隔开；`opencode-qa` 则按本项目需求主动复用本机 OpenCode 环境。

| 项目 | `codex-qa` | `opencode-qa` |
| --- | --- | --- |
| Agent 运行位置 | Linux 容器内 | Mac 宿主机 |
| CLI 是否在镜像内 | 是 | 否 |
| 认证 | 独立 Docker volume | 本机 OpenCode 默认认证 |
| 配置与缓存 | 容器 tmpfs | 本机默认目录 |
| 项目目录挂载 | 默认不挂载 | 不挂载；stdin 直接经 HTTP 传输 |
| 本机文件读取 | 仅显式只读挂载 | 宿主 OpenCode 按本机权限直接读取 |

原生 OpenCode 会照常使用并可能更新下列目录：

```text
~/.config/opencode
~/.local/share/opencode
~/.cache/opencode
~/.opencode
```

这正是本方案的预期行为。两个 Docker 镜像不会使用 Mac 的 `~/.codex`，本项目也不需要挂载该目录。

## 3. 项目文件

| 文件 | 作用 |
| --- | --- |
| `opencode-host.sh` | 在 Mac 上启动、停止和检查原生 OpenCode server |
| `opencode-backend.js` | OpenCode HTTP 客户端、会话清理、文件输入和 token 映射 |
| `opencode-qa-run.js` | 一次性 stdin QA 命令行入口 |
| `opencode-openai-api.js` | Responses/Chat Completions 兼容网关 |
| `opencode-sampler-config.json` | API 专用 `chat-sampler` agent 配置 |
| `opencode-chat-sampler-prompt.txt` | 无状态纯聊天传输契约 |
| `Dockerfile.opencode-runner` | 构建 `opencode-qa:runner` |
| `Dockerfile.opencode-api` | 构建 `opencode-qa:api` |
| `.opencode-qa-runtime/` | 启动后生成的密码、env 文件、PID 和日志；不会进入镜像 |

`.dockerignore` 和 `.gitignore` 都排除了 `.opencode-qa-runtime`。

## 4. 第一次启动

先确认 Docker Desktop 已运行、本机 OpenCode 已认证，并且目标模型可用：

```bash
docker info >/dev/null
/Users/yourname/.opencode/bin/opencode --version
/Users/yourname/.opencode/bin/opencode models \
  | grep 'opencode-go/qwen3.7-plus'
```

默认端口不应已有其他监听器：

```bash
lsof -nP -iTCP:4096 -sTCP:LISTEN
lsof -nP -iTCP:8001 -sTCP:LISTEN
```

两条命令没有输出表示端口空闲。若 4096 已被其他 OpenCode 占用，可停止旧实例，或为本方案统一设置另一个 `OPENCODE_HOST_PORT`。

所有后续命令均在本项目目录执行。`/Users/yourname/ssd1` 在当前机器上是指向 `/Volumes/SSD1` 的符号链接；两条路径指向同一项目：

```bash
cd /path/to/isolated-ai-cli-gateway
```

第一次使用先构建两个镜像：

```bash
docker build \
  -f Dockerfile.opencode-runner \
  -t opencode-qa:runner \
  .

docker build \
  -f Dockerfile.opencode-api \
  -t opencode-qa:api \
  .
```

### 4.1 启动 Mac 原生后端

```bash
./opencode-host.sh start
```

脚本会：

1. 使用 `/Users/yourname/.opencode/bin/opencode`；
2. 不覆盖 `HOME`、`XDG_CONFIG_HOME`、`XDG_DATA_HOME` 或 `XDG_CACHE_HOME`；
3. 首次启动时分别生成 OpenCode Basic Auth 密码和外层 API bearer key；
4. 以 Basic Auth 启动 `opencode serve`；
5. 通过 `OPENCODE_CONFIG` 加载项目内的 `chat-sampler` agent；
6. 在 `.opencode-qa-runtime/docker.env` 写入容器所需环境变量；
7. 等待 `/global/health` 返回成功。

这些随机值会保存在 `.opencode-qa-runtime` 并在以后启动时复用，不会每次轮换。只有主动删除相应文件才会生成新值；若轮换了端口或任一 key，已有 API 容器必须删除并重新创建，Docker 不会自动重新读取 env-file。

默认宿主工作目录为：

```text
/tmp/opencode-qa-work
```

脚本会自动创建该目录；Mac 重启清空 `/tmp` 后，下次 `start` 会重新创建。这样 OpenCode 不会把本项目自动当作 QA 请求的项目上下文。要显式更换后端工作目录，可在启动前设置：

```bash
OPENCODE_HOST_WORKDIR=/absolute/host/path ./opencode-host.sh start
```

如需改端口，后续所有 `start`、`status`、`stop` 命令都应传入同一个 `OPENCODE_HOST_PORT`。`start` 生成的 `docker.env` 会记住 Docker 应连接的端口。

### 4.2 检查状态

```bash
./opencode-host.sh status
./opencode-host.sh logs
```

`logs` 会持续跟踪日志，按 `Ctrl-C` 只会退出日志查看，不会停止 OpenCode server。

### 4.3 运行时文件

```text
.opencode-qa-runtime/
├── api-key          # 外层 OpenAI 兼容 API bearer key，mode 600
├── docker.env       # Docker 连接参数和两个独立 key，mode 600
├── opencode.log     # 本脚本启动的 server 标准输出/错误
├── opencode.pid     # 宿主进程 PID
└── server-password  # Basic Auth 密码，mode 600
```

不要把这个目录提交、复制进镜像或发给其他人。

## 5. 使用一次性 QA runner

### 5.1 分析 stdin 中的代码

```bash
printf '%s\n' \
  'def divide(a, b):' \
  '    return a / b' \
| docker run --rm -i \
    --read-only \
    --tmpfs /tmp:rw,nosuid,nodev,size=64m \
    --env-file "$(./opencode-host.sh env-file)" \
    opencode-qa:runner \
    '只分析 stdin 中的 Python 代码，报告明确的正确性和异常处理问题。'
```

这里没有挂载 Mac 项目目录。stdin 经容器转发给宿主 OpenCode；每次请求创建一个 OpenCode session，完成后立即调用 `DELETE /session/:id` 清理。

会话删除不代表本机 OpenCode 完全无状态。模型目录、缓存、日志、数据库 WAL 或统计信息仍可能按 OpenCode 默认逻辑更新。

实现会在正常完成、模型报错和大多数请求异常路径中用 `finally` 尝试删除 session；如果宿主连接中断导致删除也失败，runner 会输出 warning，OpenCode 中可能遗留 session。可在 Mac 上检查并删除：

```bash
/Users/yourname/.opencode/bin/opencode session list
/Users/yourname/.opencode/bin/opencode session delete <session-id>
```

### 5.2 从文件传入内容

```bash
cat /absolute/path/to/example.py \
| docker run --rm -i \
    --read-only \
    --tmpfs /tmp:rw,nosuid,nodev,size=64m \
    --env-file "$(./opencode-host.sh env-file)" \
    opencode-qa:runner \
    '只分析 stdin，最多列出五个明确问题。'
```

### 5.3 JSON 输出

```bash
printf 'const value = JSON.parse(input)\n' \
| docker run --rm -i \
    --read-only \
    --tmpfs /tmp:rw,nosuid,nodev,size=64m \
    --env-file "$(./opencode-host.sh env-file)" \
    opencode-qa:runner \
    --json \
    '检查异常处理。'
```

JSON 中包含 `text`、`model` 和完整 `usage`。

### 5.4 指定模型或 variant

默认模型为：

```text
opencode-go/qwen3.7-plus
```

覆盖模型：

```bash
printf 'hello\n' \
| docker run --rm -i \
    --read-only \
    --tmpfs /tmp:rw,nosuid,nodev,size=64m \
    --env-file "$(./opencode-host.sh env-file)" \
    opencode-qa:runner \
    --model opencode-go/qwen3.7-plus \
    --variant high \
    '简短回答。'
```

variant 是否有效由所选 provider/model 决定。

### 5.5 宿主本地图片

`qwen3.7-plus` 当前模型元数据声明支持图片输入。因为真正执行模型请求的是 Mac 原生 OpenCode，图片不需要挂载进 Docker；传入 Mac 上的绝对路径即可：

```bash
docker run --rm \
  --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=64m \
  --env-file "$(./opencode-host.sh env-file)" \
  opencode-qa:runner \
  --image /Users/yourname/Pictures/example.png \
  '描述图片中的主要内容。'
```

路径由宿主 OpenCode 读取。它必须是 Mac 上存在且当前用户可读的绝对路径。

普通本地文件可使用同一机制；`--file` 是 `--image` 的别名，MIME type 会按扩展名推断：

```bash
docker run --rm \
  --env-file "$(./opencode-host.sh env-file)" \
  opencode-qa:runner \
  --file /Users/yourname/Documents/example.pdf \
  '概括这个文件。'
```

文件类型是否能被模型理解取决于 OpenCode provider/model 能力；当前 `qwen3.7-plus` 元数据声明图片输入可用，但 PDF 输入不可用。

### 5.6 工具和会话选项

默认会从宿主 OpenCode 的 `/experimental/tool/ids` 枚举工具并逐个禁用；若枚举接口不可用，则退回到内置禁用清单，包括 `bash`、`read`、`write`、`edit`、`apply_patch`、`webfetch`、`websearch` 和 `skill`。这让 runner 更接近只读分析器。

确实需要使用本机 OpenCode 的工具时：

```bash
docker run --rm -i \
  --env-file "$(./opencode-host.sh env-file)" \
  opencode-qa:runner \
  --allow-tools \
  '执行需要工具的任务。'
```

这会恢复宿主 OpenCode 的正常权限行为，不再是隔离 QA。仅在明确理解影响时使用。

保留 session 供后续本机 OpenCode 查看：

```bash
docker run --rm -i \
  --env-file "$(./opencode-host.sh env-file)" \
  opencode-qa:runner \
  --keep-session \
  --json \
  '回答这个问题。'
```

JSON 的 `session_id` 会包含保留下来的 ID。可在 Mac 上重新打开交互界面：

```bash
/Users/yourname/.opencode/bin/opencode --session <session-id>
```

## 6. Token 统计

runner 默认把回答写到 stdout，把 token 明细写到 stderr：

```text
token usage
input tokens: 31,085 (uncached: 6; cached: 0; cache write: 31,079)
output tokens: 248 (visible: 248; reasoning: 0)
total tokens: 31,333
```

字段映射：

| 输出字段 | OpenCode 1.18.16 字段 |
| --- | --- |
| uncached | `info.tokens.input` |
| cached | `info.tokens.cache.read` |
| cache write | `info.tokens.cache.write` |
| visible | `info.tokens.output` |
| reasoning | `info.tokens.reasoning` |
| total | `info.tokens.total` |

OpenCode 会把完整 agent prompt、工具定义和系统上下文计入 cache write/read，因此即使用户输入很短，首次请求的 cache write 也可能很大。

## 7. 启动 OpenAI 兼容 API

### 7.1 创建常驻网关容器

先确认宿主后端健康：

```bash
./opencode-host.sh status
```

再启动网关：

```bash
docker run -d \
  --name opencode-qa-api \
  --restart unless-stopped \
  --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=64m \
  --env-file "$(./opencode-host.sh env-file)" \
  -p 127.0.0.1:8001:8001 \
  opencode-qa:api
```

端口只发布到 Mac 回环地址，不向局域网暴露。

检查：

```bash
curl http://127.0.0.1:8001/healthz
docker inspect opencode-qa-api --format '{{json .State.Health}}'
```

外层 API bearer key 与宿主 OpenCode Basic Auth 密码默认是两个独立随机值。只把外层 key 导入当前 shell：

```bash
export OPENCODE_QA_LOCAL_KEY="$(./opencode-host.sh api-key)"
```

如需临时覆盖外层 key，可在 `--env-file` 后增加，并让客户端使用同一个值：

```bash
export OPENCODE_QA_LOCAL_KEY='replace-with-a-different-local-key'

docker run -d \
  --name opencode-qa-api \
  --restart unless-stopped \
  --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=64m \
  --env-file "$(./opencode-host.sh env-file)" \
  -e OPENCODE_QA_API_KEY="$OPENCODE_QA_LOCAL_KEY" \
  -p 127.0.0.1:8001:8001 \
  opencode-qa:api
```

### 7.2 Responses API

```bash
curl http://127.0.0.1:8001/v1/responses \
  -H "Authorization: Bearer $OPENCODE_QA_LOCAL_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "opencode-go/qwen3.7-plus",
    "input": "用一句话说明什么是幂等性。",
    "store": false
  }'
```

返回体包含标准风格字段：

```text
id, object, created_at, status, model, output, output_text, usage
```

### 7.3 Chat Completions API

Chat Completions 会把 `system` 和 `developer` 消息从普通对话转录中分离，并通过 OpenCode 原生 `message.system` 传递；只有 `user` 和 `assistant` 消息进入会话正文。这样目标助手提示词不会降级成普通文本，也不会被 `plan` agent 语境覆盖。

```bash
curl http://127.0.0.1:8001/v1/chat/completions \
  -H "Authorization: Bearer $OPENCODE_QA_LOCAL_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "opencode-go/qwen3.7-plus",
    "messages": [
      {"role": "system", "content": "回答要简短。"},
      {"role": "user", "content": "什么是幂等性？"}
    ]
  }'
```

### 7.4 流式返回

```bash
curl -N http://127.0.0.1:8001/v1/chat/completions \
  -H "Authorization: Bearer $OPENCODE_QA_LOCAL_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "opencode-go/qwen3.7-plus",
    "messages": [{"role": "user", "content": "列出三种 HTTP 方法。"}],
    "stream": true,
    "stream_options": {"include_usage": true}
  }'
```

当前网关使用 OpenCode 的同步 `POST /session/:id/message`。因此 SSE 外形与 OpenAI 客户端兼容，但模型完成前不会逐 token 发送；完成后才发出文本 delta、finish 和 usage。它是“缓冲式流”，不是真正的实时 token stream。

### 7.5 官方 OpenAI Python SDK

```python
import os
from openai import OpenAI

client = OpenAI(
    api_key=os.environ["OPENCODE_QA_LOCAL_KEY"],
    base_url="http://127.0.0.1:8001/v1",
)

response = client.responses.create(
    model="opencode-go/qwen3.7-plus",
    input="只回答 OK。",
    store=False,
)
print(response.output_text)

chat = client.chat.completions.create(
    model="opencode-go/qwen3.7-plus",
    messages=[{"role": "user", "content": "只回答 OK。"}],
)
print(chat.choices[0].message.content)
```

### 7.6 API 中传本机图片

Responses API：

```bash
curl http://127.0.0.1:8001/v1/responses \
  -H "Authorization: Bearer $OPENCODE_QA_LOCAL_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "opencode-go/qwen3.7-plus",
    "input": [{
      "role": "user",
      "content": [
        {"type": "input_text", "text": "描述这张图片。"},
        {"type": "input_image", "image_url": "/Users/yourname/Pictures/example.png"}
      ]
    }]
  }'
```

Chat Completions API：

```json
{
  "model": "opencode-go/qwen3.7-plus",
  "messages": [{
    "role": "user",
    "content": [
      {"type": "text", "text": "描述这张图片。"},
      {"type": "image_url", "image_url": {"url": "/Users/yourname/Pictures/example.png"}}
    ]
  }]
}
```

网关只接受 Mac 绝对路径或 `file://` URL，不读取、不解码图片，也不请求网络图片。路径原样交给宿主 OpenCode。

## 8. 兼容范围和明确边界

已实现：

- `GET /healthz`
- `GET /v1/models`
- `GET /v1/models/:id`
- `POST /v1/responses`
- `GET /v1/responses/:id`
- `DELETE /v1/responses/:id`
- `POST /v1/chat/completions`
- 非流式与缓冲式 SSE
- system/developer/user/assistant 文本消息
- `previous_response_id` 的进程内上下文拼接
- JSON object/JSON schema 输出请求
- Mac 本地绝对路径图片/文件输入
- OpenCode token、cache read、cache write、reasoning 明细

未实现或不保证一致：

- 真正逐 token 的实时流
- OpenAI tool/function calling 请求与返回
- audio、视频输出、图片生成、Files API `file_id`
- 网络图片 URL、Base64 data URL
- embeddings、moderations、batches、fine-tuning 等其他 OpenAI API
- OpenAI 服务端采样参数的完全等价语义
- OpenAI 内部模型名；模型必须使用 OpenCode 的 `provider/model`
- OpenAI 后台任务、conversation 对象和持久化 response store

`previous_response_id` 只保存在 API 容器内存中，默认最多 128 条、保存 1 小时；容器重启即消失。底层 OpenCode session 默认在每次响应后删除。

Responses/Chat usage 中的 `cache_write_tokens`、`uncached_tokens` 和 `visible_tokens` 是有用的扩展字段，不是 OpenAI 所有 SDK 都定义的标准字段；通常会被未知字段兼容逻辑忽略。

## 9. 安全边界

这一方案比 `codex-qa` 更信任宿主环境，必须明确：

- OpenCode server 以当前 Mac 用户权限运行；
- server 能接触该用户原本就能接触的文件；
- OpenCode 官方 server 还包含 shell、文件和 PTY 等能力；
- runner/API 消息默认禁用工具，但这不等同于把整个 OpenCode server 变成安全沙箱；
- 当前 Docker Desktop 已验证可通过 `host.docker.internal` 访问仅监听 `127.0.0.1:4096` 的宿主 server，因此默认不向局域网监听；
- 必须保留 Basic Auth；如果旧版 Docker Desktop 无法访问回环监听，确需设置 `OPENCODE_HOST_BIND=0.0.0.0` 时，应先确认 macOS 防火墙和网络环境可信；
- 外层 API key 与宿主 server 密码相互独立；
- 外层 API 只应发布为 `127.0.0.1:8001:8001`。

此外，本地图片/文件路径没有 allowlist。持有外层 API key 的调用者可以提交宿主绝对路径，宿主 OpenCode 会尝试以当前 Mac 用户权限读取该文件。因此这个 key 只能交给本机可信调用者。本方案不应直接作为公网或多租户服务。

## 10. 管理与清理

查看 API 日志：

```bash
docker logs -f opencode-qa-api
```

停止和启动 API：

```bash
docker stop opencode-qa-api
docker start opencode-qa-api
```

删除 API 容器：

```bash
docker rm -f opencode-qa-api
```

停止宿主 OpenCode：

```bash
./opencode-host.sh stop
```

Docker Desktop 重启后，未被人工停止的 `opencode-qa-api` 会按 `unless-stopped` 尝试恢复；如果之前执行过 `docker stop`，请显式运行 `docker start opencode-qa-api`。Mac 原生 OpenCode server 仍需运行 `./opencode-host.sh start`。密码文件会被复用，所以在后端恢复前 API 容器只是 unhealthy，后端恢复后健康检查会自行通过。

若重新构建了 `opencode-qa:api`、修改了端口或轮换了 key，旧容器不会自动采用新镜像或新 env。升级流程是：

```bash
docker build -f Dockerfile.opencode-api -t opencode-qa:api .
docker rm -f opencode-qa-api

docker run -d \
  --name opencode-qa-api \
  --restart unless-stopped \
  --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=64m \
  --env-file "$(./opencode-host.sh env-file)" \
  -p 127.0.0.1:8001:8001 \
  opencode-qa:api
```

删除两个镜像：

```bash
docker image rm opencode-qa:runner opencode-qa:api
```

这不会删除或修改本机 OpenCode 的配置、认证、数据库和缓存。

## 11. 构建与核验

构建：

```bash
docker build \
  -f Dockerfile.opencode-runner \
  -t opencode-qa:runner \
  .

docker build \
  -f Dockerfile.opencode-api \
  -t opencode-qa:api \
  .
```

确认镜像中没有 OpenCode：

```bash
docker run --rm \
  --entrypoint sh \
  opencode-qa:runner \
  -c 'command -v opencode >/dev/null && exit 1 || echo "OpenCode is not installed"'

docker run --rm \
  --entrypoint sh \
  opencode-qa:api \
  -c 'command -v opencode >/dev/null && exit 1 || echo "OpenCode is not installed"'
```

检查镜像：

```bash
docker image inspect \
  opencode-qa:runner \
  opencode-qa:api \
  --format '{{.RepoTags}} {{.Id}} {{.Os}}/{{.Architecture}} {{.Size}}'
```

## 12. 本次已验证基线

验证日期：2026-08-11。

- Mac OpenCode：`1.18.16`
- Mac 可执行文件：Mach-O ARM64
- 模型：`opencode-go/qwen3.7-plus`
- Docker 容器到 `host.docker.internal`：连通
- 仅监听 `127.0.0.1` 的宿主后端仍可由当前 Docker Desktop 访问：成功
- 外层 API key 与 OpenCode server password 分离：成功
- runner stdin QA：成功
- runner 读取 Mac 绝对图片路径且不 bind mount：成功
- runner 默认会话删除：成功
- runner token/cache 统计：成功
- API bearer 鉴权：未授权请求返回 401
- `GET /v1/models`：包含 `opencode-go/qwen3.7-plus`
- Responses API：真实请求成功
- Chat Completions API：真实请求成功
- Chat SSE + usage：成功
- Docker healthcheck：healthy
- 两个镜像内 `command -v opencode`：均不存在

当前镜像均为 Linux/ARM64，大小约 80 MB。以后升级本机 OpenCode 时无需重建镜像；但如果 OpenCode server HTTP schema 出现不兼容变化，应重新执行本节的冒烟测试。
