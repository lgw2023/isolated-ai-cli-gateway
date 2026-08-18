# Cursor QA：宿主原生 Cursor CLI + 两个轻量 Docker 镜像

这套封装复用本机已经登录的 Cursor CLI：

```text
/Users/yourname/.local/bin/agent
```

它提供两个 Linux/ARM64 镜像：

| 镜像 | 用途 |
| --- | --- |
| `cursor-qa:runner` | 从 stdin 接收文本，执行一次性只读 QA |
| `cursor-qa:api` | 暴露接近 OpenAI Responses API 和 Chat Completions API 的本机 HTTP 接口 |

镜像里没有 Cursor CLI、`~/.cursor` 或 Cursor 登录凭据。真正的 Cursor
进程运行在 Mac 上；容器只调用项目提供的、带随机 bearer token 的宿主代理。

## 1. 为什么采用宿主薄封装

Cursor 官方 CLI 支持适合自动化的 print mode、`json`/`stream-json` 输出、模型选择、
`ask`/`plan` 只读模式和 sandbox，但没有像 OpenCode `serve` 那样的 HTTP server。
因此本项目用 `cursor-host.js` 把每个请求转换为一次原生 CLI 调用：

```text
客户端或流水线
        |
        | stdin / 127.0.0.1:8002
        v
cursor-qa:runner 或 cursor-qa:api（Linux，无 Cursor 凭据）
        |
        | Bearer token + host.docker.internal:4100
        v
cursor-host.js（Mac，127.0.0.1:4100）
        |
        | stdin，不把 prompt 放进进程参数
        v
/Users/yourname/.local/bin/agent --print --output-format json
  --mode ask --sandbox enabled --trust --workspace /tmp/cursor-qa-work
```

官方参考：

- [Cursor CLI 参数](https://docs.cursor.com/en/cli/reference/parameters)
- [Cursor headless / CI](https://docs.cursor.com/en/cli/headless)
- [Cursor 输出格式](https://docs.cursor.com/en/cli/reference/output-format)
- [Cursor CLI permissions](https://docs.cursor.com/cli/reference/permissions)
- [Docker Desktop `host.docker.internal`](https://docs.docker.com/desktop/features/networking/)

## 2. 安全默认值和边界

每次请求都固定使用：

```text
--print
--output-format json
--mode ask                 # runner 可显式改为 plan
--sandbox enabled
--trust
--workspace /tmp/cursor-qa-work
```

封装没有暴露 `--force` 或 `--yolo`。独立 workspace 的 `.cursor/cli.json` 还会拒绝：

```json
{
  "permissions": {
    "allow": [],
    "deny": ["Shell(*)", "Read(**)", "Read(/**)", "Write(**)", "Write(/**)"]
  }
}
```

这使默认通道适合文本问答和代码片段审查，不适合让 Cursor 修改工程。当前实现也主动拒绝
图片和本机文件输入，避免把 Mac 路径变成隐式读取能力。

仍需理解以下边界：

- Cursor CLI 运行在 Mac 上，会使用当前用户的正常 Cursor 登录和 `~/.cursor` 状态；
- Cursor CLI 没有公开的 ephemeral/delete-session 参数，每次调用可能保留聊天元数据；
- CLI 的 JSON 完成结果不提供 token 数量，所以 runner JSON 和 API `usage` 返回 `null`；
- API 的流式响应是兼容外形，当前由一次完整 CLI JSON 结果在结束时写出，不是 token 级增量；
- `--trust` 只跳过独立空 workspace 的信任提示，不代表允许写文件或执行 shell；只读 mode、
  sandbox 和项目 deny 规则仍同时生效。

## 3. 当前验证基线

2026-08-15 在本机验证：

```text
Cursor CLI: 2026.07.23-e383d2b
认证状态: 已登录
模型目录: 204 个当前账号可见 id
默认模型: auto
```

模型目录会随 Cursor 账号和服务端配置变化。目录可见不代表每个模型都逐一完成过真实推理。
本次真实冒烟只验证了 `auto`。

## 4. 项目文件

| 文件 | 作用 |
| --- | --- |
| `cursor-host.sh` | 启动、停止、检查 Mac 原生代理并管理随机 key |
| `cursor-host.js` | 安全调用 Cursor CLI，提供 `/healthz`、`/models`、`/run` |
| `cursor-backend.js` | 容器到宿主代理的 HTTP 客户端 |
| `cursor-qa-run.js` | stdin runner |
| `cursor-openai-api.js` | Cursor API 入口，复用项目的 OpenAI 兼容协议层 |
| `Dockerfile.cursor-runner` | 构建 `cursor-qa:runner` |
| `Dockerfile.cursor-api` | 构建 `cursor-qa:api` |
| `.cursor-qa-runtime/` | 随机 key、PID、日志和 Docker env；已排除出构建上下文 |

## 5. 构建和启动

在本项目目录执行：

```bash
cd /path/to/isolated-ai-cli-gateway

docker build \
  -f Dockerfile.cursor-runner \
  -t cursor-qa:runner \
  .

docker build \
  -f Dockerfile.cursor-api \
  -t cursor-qa:api \
  .

./cursor-host.sh start
./cursor-host.sh status
```

宿主代理默认只监听 `127.0.0.1:4100`。启动脚本会确认 Cursor CLI 已认证，并生成两套
独立随机值：容器到宿主的内部 token，以及客户端调用 API 容器的外层 bearer key。

状态和日志：

```bash
./cursor-host.sh status
./cursor-host.sh logs
./cursor-host.sh env-file
```

`logs` 用 `Ctrl-C` 退出只会停止跟踪，不会停止代理。

## 6. 一次性 runner

```bash
printf '%s\n' \
  'def divide(a, b):' \
  '    return a / b' \
| docker run --rm -i \
    --read-only \
    --tmpfs /tmp:rw,nosuid,nodev,size=64m \
    --env-file "$(./cursor-host.sh env-file)" \
    cursor-qa:runner \
    '只分析 stdin，报告明确的正确性和异常处理问题。'
```

JSON 输出：

```bash
printf '2+2 等于多少？\n' \
| docker run --rm -i \
    --read-only \
    --tmpfs /tmp:rw,nosuid,nodev,size=64m \
    --env-file "$(./cursor-host.sh env-file)" \
    cursor-qa:runner \
    --json \
    '只回复数字。'
```

结果包括 `text`、`model`、Cursor `session_id`、耗时和 `usage: null`。

指定精确模型：

```bash
printf 'hello\n' \
| docker run --rm -i \
    --read-only \
    --tmpfs /tmp:rw,nosuid,nodev,size=64m \
    --env-file "$(./cursor-host.sh env-file)" \
    cursor-qa:runner \
    --model gpt-5.6-sol-low \
    '简短回答。'
```

封装不会把 `reasoning_effort` 猜测映射为另一个 Cursor 模型。需要不同 effort 或 fast
变体时，应直接传 Cursor `agent models` 返回的精确 model id。

## 7. OpenAI 兼容 API

创建常驻 API 容器：

```bash
docker run -d \
  --name cursor-qa-api \
  --restart unless-stopped \
  --init \
  --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=64m \
  --env-file "$(./cursor-host.sh env-file)" \
  -p 127.0.0.1:8002:8002 \
  cursor-qa:api
```

只发布到 Mac 回环地址。健康检查：

```bash
curl http://127.0.0.1:8002/healthz
```

读取外层 key 到当前 shell；不要输出、提交或转发它：

```bash
export CURSOR_QA_LOCAL_API_KEY="$(./cursor-host.sh api-key)"
```

Responses API：

```bash
curl http://127.0.0.1:8002/v1/responses \
  -H "Authorization: Bearer $CURSOR_QA_LOCAL_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "auto",
    "input": "检查这段 Python：def divide(a, b): return a / b"
  }'
```

Chat Completions API：

```bash
curl http://127.0.0.1:8002/v1/chat/completions \
  -H "Authorization: Bearer $CURSOR_QA_LOCAL_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "只回复 hello"}]
  }'
```

查询当前模型目录：

```bash
curl http://127.0.0.1:8002/v1/models \
  -H "Authorization: Bearer $CURSOR_QA_LOCAL_API_KEY"
```

`/v1/responses` 支持项目现有的短期 `previous_response_id` 网关缓存；它不等同于恢复 Cursor
原生聊天。工具调用、background、音频、远程 URL 图片、本机文件和隐式 reasoning effort
映射均不支持。

## 8. 账号、模型和停止方式

代理每次都新启动本机 `agent`，所以它使用调用时当前 Cursor 登录。切换本机 Cursor 账号后，
后续请求会自然使用新账号，镜像无需重建，key 也无需轮换。可安全检查：

```bash
/Users/yourname/.local/bin/agent status
/Users/yourname/.local/bin/agent models
```

停止：

```bash
docker stop cursor-qa-api
./cursor-host.sh stop
```

重新启动：

```bash
./cursor-host.sh start
docker start cursor-qa-api
```

若修改了端口、runtime 目录或随机 key，删除并按新 env-file 重建 API 容器；已有容器不会
自动重新读取环境变量。

## 9. 排障

宿主健康、容器不健康：

```bash
./cursor-host.sh status
docker logs --tail 100 cursor-qa-api
docker inspect -f '{{json .State.Health}}' cursor-qa-api
```

模型名错误：

```bash
/Users/yourname/.local/bin/agent models
```

登录失效：

```bash
/Users/yourname/.local/bin/agent status
/Users/yourname/.local/bin/agent login
```

端口冲突：

```bash
lsof -nP -iTCP:4100 -sTCP:LISTEN
lsof -nP -iTCP:8002 -sTCP:LISTEN
```

真实推理失败时，健康检查只能证明代理链路可达；还应查看：

```bash
tail -n 100 .cursor-qa-runtime/cursor-host.log
docker logs --tail 100 cursor-qa-api
```
