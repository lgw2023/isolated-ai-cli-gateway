# Isolated AI CLI Gateway：Codex、Cursor 与 OpenCode 隔离网关

本项目为 Codex、Cursor 和 OpenCode 提供隔离的 QA runner 与 OpenAI 兼容本机 API。它把认证保留在宿主机或私有 Docker volume 中，让调用方无需直接接触 CLI 登录状态或凭据。

- Codex 运行在受约束的容器中，可通过 `docker exec` 执行一次性代码 QA，也可通过 `codex-qa:api` 使用 Responses 和 Chat Completions 接口。
- Cursor 和 OpenCode 使用带认证的宿主代理；轻量 Linux 镜像不包含原生 CLI 或登录材料。
- 默认工作区、运行数据库、缓存、日志和临时 schema 与宿主项目隔离。

为保持现有部署命令兼容，部分镜像、脚本和环境变量仍沿用 `codex-qa`、`cursor-qa` 与 `opencode-qa` 前缀。完整的构建、认证、审计、回滚和排障过程见 [codex-qa-docker-usage.md](./codex-qa-docker-usage.md)、[cursor-qa-usage.md](./cursor-qa-usage.md) 和 [opencode-qa-usage.md](./opencode-qa-usage.md)。

需要在不改变上述默认容器的前提下并行使用两套 Codex 账号和两套 OpenCode 账号时，使用 [qa-account-lanes.sh](./qa-account-lanes.sh)。账号固定映射如下：

| 实际登录邮箱 | 命令前缀 | Codex | OpenCode Go |
| --- | --- | --- | --- |
| `account-a@example.com` | `account-a` | 6 个目录可见模型；默认/已实测 `gpt-5.6-sol`；API `127.0.0.1:18010` | 18 个目录可见模型；默认/已实测 `opencode-go/qwen3.7-plus`；API `127.0.0.1:18012` |
| `account-b@example.com` | `account-b` | 6 个目录可见模型；默认/已实测 `gpt-5.6-sol`；API `127.0.0.1:18011` | 18 个目录可见模型；默认/已实测 `opencode-go/qwen3.7-plus`；API `127.0.0.1:18013` |

以上邮箱是公开文档中的示例标识；部署时请使用自己的账号，并继续把认证材料保存在私有运行时目录或 Docker volume 中。

完整模型账号矩阵、模型目录刷新命令、具体服务、容器、认证位置、启动停止、API 调用、密钥轮换和排障步骤见 [multi-account-qa-usage.md](./multi-account-qa-usage.md)。目录可见不代表全部模型都已逐一完成真实推理。历史默认资源不属于这张账号映射表，不要据此推断其登录邮箱。

## 1. 项目组成

| 资源 | 作用 |
| --- | --- |
| `codex-qa:base` | Node.js、Git、CA 证书和 Codex CLI；不含凭据 |
| `codex-qa:minimal-no-token-stats` | 默认禁用 bundled skills 的回滚镜像 |
| `codex-qa:minimal` | 常用 CLI 镜像，额外输出完整 token 用量 |
| `codex-qa:token-stats` | `codex-qa:minimal` 的同镜像别名 |
| `codex-qa:api` | OpenAI 兼容 HTTP 网关，支持文本和本地图片输入 |
| `codex-qa-auth` | 只保存 `auth.json` 的 Docker named volume |
| `codex-qa-api-key` | 可选，只保存 HTTP 网关 Bearer key 的 named volume |

当前镜像基于 Linux/ARM64、Node.js 22 和 Codex CLI 0.146.1 构建。Apple Silicon 不需要指定 `linux/amd64`。

项目文件：

| 文件 | 内容 |
| --- | --- |
| `Dockerfile` | 在 minimal 镜像上加入 token 统计包装层 |
| `codex-token-stats.js` | `codex exec` 的人类可读输出与 token 明细 |
| `Dockerfile.api` | 构建 API 网关镜像 |
| `codex-api-entrypoint.sh` | 把只读认证卷复制到临时 `CODEX_HOME` 后启动服务 |
| `codex-openai-api.js` | Responses/Chat Completions 兼容网关 |
| `codex-qa-docker-usage.md` | 完整操作与维护手册 |
| `qa-account-lanes.sh` | 在默认资源旁按邮箱前缀管理两个账号的隔离通道 |
| `opencode-lane-host.sh` | 由双账号脚本安装到私有目录的无凭据 OpenCode 启动器 |
| `multi-account-qa-usage.md` | Codex / OpenCode 双账号并行隔离说明 |
| `cursor-qa:runner` | 无 Cursor 凭据的 stdin QA 调用镜像 |
| `cursor-qa:api` | Cursor 的 OpenAI 兼容 API 调用镜像 |
| `cursor-host.sh` / `cursor-host.js` | 本机 Cursor CLI 的认证代理与运行管理 |
| `cursor-qa-usage.md` | Cursor 构建、启动、安全边界与完整调用说明 |

## 2. 隔离模型

```text
Mac 客户端
    |
    |  stdin 或 127.0.0.1:8000
    v
只读容器根文件系统
    |-- /codex-home  tmpfs：认证副本、缓存、数据库、日志
    |-- /work        tmpfs：一次性工作目录
    |-- /tmp         tmpfs：临时文件和 JSON Schema
    |-- /auth        codex-qa-auth:ro
    `-- 图片目录      可选的同路径只读 bind mount
```

关键边界：

- 镜像内没有 `auth.json`、API key 或 Mac 用户配置；
- `codex-qa-auth` 始终以只读方式挂载；
- 容器启动时只把 `auth.json` 复制进 `/codex-home` tmpfs；
- 根文件系统为只读，Codex sandbox 也使用 `read-only`；
- 文本 QA 不挂载任何 Mac 项目目录，代码通过 stdin 传入；
- 图片模式只挂载图片所在的最小目录，而且必须为只读；
- 不要挂载 `/Users/yourname`、`/Volumes` 或 Mac 的 `~/.codex`。

推理仍需要访问 OpenAI 服务，所以真实 QA 容器不能使用 `--network none`。

## 3. 常驻 CLI 容器

### 3.1 创建

认证卷 `codex-qa-auth` 已存在并完成登录时，可创建常驻容器：

```bash
docker run -d \
  --name codex-qa \
  --restart unless-stopped \
  --read-only \
  --tmpfs /codex-home:rw,nosuid,nodev,size=256m,mode=700 \
  --tmpfs /work:rw,nosuid,nodev,size=128m,mode=700 \
  --tmpfs /tmp:rw,nosuid,nodev,size=128m,mode=1777 \
  --workdir /work \
  -e CODEX_HOME=/codex-home \
  -v codex-qa-auth:/auth:ro \
  --entrypoint sh \
  codex-qa:minimal \
  -c '
    set -eu
    install -m 600 /auth/auth.json /codex-home/auth.json
    exec sleep infinity
  '
```

检查：

```bash
docker exec codex-qa codex --version
docker exec codex-qa codex login status
```

### 3.2 执行一次性 QA

```bash
cat src/example.py | docker exec -i \
  codex-qa \
  codex exec \
    --ephemeral \
    --skip-git-repo-check \
    --sandbox read-only \
    "只分析 stdin 中的代码，报告明确的正确性、边界条件和异常处理问题。"
```

文件由 Mac 上的 `cat` 读取，容器只收到 stdin 内容；项目目录没有进入容器。`--ephemeral` 不保存本次会话，但容器运行期状态仍会暂存在 `/codex-home` tmpfs。

默认会在 stderr 末尾输出：

```text
token usage
input tokens: 12,140 (cached: 9,984; uncached: 2,156; cache write: 0)
output tokens: 40 (reasoning: 0)
total tokens: 12,180 (effective non-cached + output: 2,196)
```

最终回答写入 stdout。需要同时保存回答和统计：

```bash
cat src/example.py | docker exec -i codex-qa \
  codex exec --ephemeral --skip-git-repo-check --sandbox read-only \
  "只分析 stdin 中的代码，报告明确问题。" \
  > qa-result.txt 2>&1
```

需要 Codex 原始 JSONL 时显式加入 `--json`。需要临时关闭统计包装层时：

```bash
docker exec -e CODEX_QA_TOKEN_STATS=0 -i codex-qa codex exec ...
```

### 3.3 交互式使用

```bash
docker exec -it codex-qa codex --sandbox read-only
```

交互上下文和会话文件只存在于 tmpfs，停止或重启容器后无法恢复。

## 4. 启动 OpenAI 兼容 API

### 4.1 创建独立网关 key

只需执行一次：

```bash
docker volume create codex-qa-api-key

docker run --rm \
  -v codex-qa-api-key:/key \
  --entrypoint sh \
  codex-qa:api \
  -c 'umask 077; od -An -N32 -tx1 /dev/urandom | tr -d " \n" > /key/api-key'
```

这个 key 只保护本机 HTTP 网关，不是 OpenAI Platform API key，也不替代 `codex-qa-auth` 中的 Codex 登录状态。

### 4.2 创建 API 容器

纯文本模式：

```bash
docker run -d \
  --name codex-qa-api \
  --restart unless-stopped \
  --init \
  --read-only \
  --tmpfs /codex-home:rw,nosuid,nodev,size=256m,mode=700 \
  --tmpfs /work:rw,nosuid,nodev,size=128m,mode=700 \
  --tmpfs /tmp:rw,nosuid,nodev,size=128m,mode=1777 \
  --workdir /work \
  -e CODEX_HOME=/codex-home \
  -e CODEX_QA_API_KEY_FILE=/api-key/api-key \
  -e CODEX_API_MAX_CONCURRENCY=2 \
  -v codex-qa-auth:/auth:ro \
  -v codex-qa-api-key:/api-key:ro \
  -p 127.0.0.1:8000:8000 \
  codex-qa:api
```

健康检查：

```bash
curl http://127.0.0.1:8000/healthz
```

预期返回：

```json
{"status":"ok"}
```

端口只发布到 Mac 回环地址。不要改成 `-p 8000:8000` 对外暴露，除非已经另行配置 TLS、防火墙、身份验证和限流。

### 4.3 在当前 shell 中读取网关 key

```bash
export CODEX_QA_LOCAL_API_KEY="$(docker run --rm \
  -v codex-qa-api-key:/key:ro \
  --entrypoint sh \
  codex-qa:api \
  -c 'cat /key/api-key')"
```

不要把 key 输出、提交到仓库或写入请求示例。

## 5. HTTP API 用法

### 5.1 Responses API

```bash
curl http://127.0.0.1:8000/v1/responses \
  -H "Authorization: Bearer $CODEX_QA_LOCAL_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "gpt-5.6-sol",
    "input": "检查这段 Python 代码的明确问题：def divide(a, b): return a / b"
  }'
```

流式外形：

```bash
curl -N http://127.0.0.1:8000/v1/responses \
  -H "Authorization: Bearer $CODEX_QA_LOCAL_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-5.6-sol","input":"只回复 hello","stream":true}'
```

### 5.2 Chat Completions API

```bash
curl http://127.0.0.1:8000/v1/chat/completions \
  -H "Authorization: Bearer $CODEX_QA_LOCAL_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "gpt-5.6-sol",
    "messages": [
      {"role": "system", "content": "回答保持简短。"},
      {"role": "user", "content": "1+1 等于多少？"}
    ]
  }'
```

Chat 流式请求使用 `"stream": true`。需要最后一个 usage chunk 时同时加入：

```json
"stream_options": {"include_usage": true}
```

### 5.3 Python SDK

```python
import os
from openai import OpenAI

client = OpenAI(
    api_key=os.environ["CODEX_QA_LOCAL_API_KEY"],
    base_url="http://127.0.0.1:8000/v1",
)

response = client.responses.create(
    model="gpt-5.6-sol",
    input="只回复 API_OK",
)

print(response.output_text)
print(response.usage)
```

现有 OpenAI SDK 客户端通常只需修改 `base_url`/`baseURL` 和网关 key；但只限于本项目已经实现的参数和响应形状，不能据此假定整套 OpenAI Platform API 都受支持。

## 6. 本地图片输入

图片不上传到网关的 Files API。客户端在请求中传入 Mac 图片的绝对路径，容器通过同路径、只读 bind mount 读取文件。

先停止并删除原 API 容器，再用图片所在的最小目录重建。以下仅为示例：

```bash
docker rm -f codex-qa-api

docker run -d \
  --name codex-qa-api \
  --restart unless-stopped \
  --init \
  --read-only \
  --tmpfs /codex-home:rw,nosuid,nodev,size=256m,mode=700 \
  --tmpfs /work:rw,nosuid,nodev,size=128m,mode=700 \
  --tmpfs /tmp:rw,nosuid,nodev,size=128m,mode=1777 \
  --workdir /work \
  -e CODEX_HOME=/codex-home \
  -e CODEX_QA_API_KEY_FILE=/api-key/api-key \
  -v codex-qa-auth:/auth:ro \
  -v codex-qa-api-key:/api-key:ro \
  --mount type=bind,src=/Users/yourname/Pictures/qa,dst=/Users/yourname/Pictures/qa,readonly \
  -p 127.0.0.1:8000:8000 \
  codex-qa:api
```

`src` 和 `dst` 必须使用相同绝对路径，这样客户端可以原样提交 Mac 路径。不要为了方便挂载整个主目录。

Responses 图片请求：

```bash
curl http://127.0.0.1:8000/v1/responses \
  -H "Authorization: Bearer $CODEX_QA_LOCAL_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "gpt-5.6-sol",
    "input": [{
      "role": "user",
      "content": [
        {"type": "input_text", "text": "简短描述这张图片。"},
        {"type": "input_image", "image_url": "/Users/yourname/Pictures/qa/example.png"}
      ]
    }]
  }'
```

Chat Completions 图片部件写法：

```json
{
  "type": "image_url",
  "image_url": {
    "url": "/Users/yourname/Pictures/qa/example.png"
  }
}
```

也接受正确编码的 `file:///...` 路径。支持一次提交多张本地图片，网关会按请求顺序映射为多个 Codex `--image` 参数。

图片输入目前不支持：

- `http://` 或 `https://` URL；
- Base64 和 Data URL；
- OpenAI Files API `file_id`；
- 图片生成、图片编辑或图片输出；
- 音频、视频和普通文件输入。

## 7. Token 统计

Responses 返回体包含：

```json
{
  "usage": {
    "input_tokens": 12459,
    "input_tokens_details": {
      "cached_tokens": 9984,
      "cache_write_tokens": 0
    },
    "output_tokens": 6,
    "output_tokens_details": {
      "reasoning_tokens": 0
    },
    "total_tokens": 12465
  }
}
```

Chat Completions 使用对应的 `prompt_tokens`、`completion_tokens`、`prompt_tokens_details` 和 `completion_tokens_details` 字段。

`cached_tokens` 已包含在 input/prompt 总数中，`reasoning_tokens` 已包含在 output/completion 总数中；不要再次相加。这里报告的是 Codex CLI 事件中的使用量，不代表本地网关单独计费。

## 8. 支持范围

当前已实现：

- `GET /healthz`
- `GET /v1/models` 和 `GET /v1/models/{model}`
- `POST /v1/responses`
- `GET /v1/responses/{id}` 和 `DELETE /v1/responses/{id}`
- `POST /v1/chat/completions`
- 普通 JSON 和 SSE 响应外形
- 文本、本地图片、system/developer/user/assistant 角色
- reasoning effort、verbosity、JSON object 和 JSON Schema 输出
- OpenAI 风格 Bearer 验证、错误体、request ID 和 usage
- `previous_response_id` 的容器内短期衔接

重要兼容边界：

- 底层是 Codex coding agent 和 ChatGPT/Codex 登录态，不是 OpenAI Platform API 的透明代理；
- 不支持 function tools、网络图片、Files API、音频、图片生成和后台任务；
- `max_output_tokens`/`max_completion_tokens` 是软提示，不是底层硬截断；
- SSE 格式兼容，但 Codex CLI 0.146.1 会在 agent message 完成后给出文本，因此不是逐 token 低延迟流；
- `previous_response_id` 默认只在当前容器内存中保留一小时、最多 128 条，容器重启后丢失；
- 非默认 `temperature`、`top_p`、`service_tier` 等不支持参数会明确返回 `400`，不会静默忽略；
- 不应把这个本机单用户网关直接用作公网、多租户或商业 OpenAI API 替代服务。

## 9. 配置

| 环境变量 | 默认值 | 作用 |
| --- | --- | --- |
| `CODEX_API_PORT` | `8000` | 容器内监听端口 |
| `CODEX_API_DEFAULT_MODEL` | `gpt-5.6-sol` | `model=codex` 时映射到的模型 |
| `CODEX_API_MAX_CONCURRENCY` | `2` | 同时运行的 Codex 进程数 |
| `CODEX_API_MAX_QUEUE` | `32` | 等待队列上限 |
| `CODEX_API_REQUEST_TIMEOUT_MS` | `900000` | 单请求超时，毫秒 |
| `CODEX_API_MAX_BODY_BYTES` | `1048576` | JSON 请求体上限，字节 |
| `CODEX_API_RESPONSE_STORE_LIMIT` | `128` | 内存 response 上限；`0` 表示禁用 |
| `CODEX_API_RESPONSE_STORE_TTL_MS` | `3600000` | 内存 response 保留时间，毫秒 |

服务默认要求 API key。只有明确设置 `CODEX_API_ALLOW_UNAUTHENTICATED=1` 才会关闭 HTTP 鉴权，不建议这样做。

## 10. 管理、清理与核验

CLI 容器：

```bash
docker logs codex-qa
docker stop codex-qa
docker start codex-qa
docker rm -f codex-qa
```

API 容器：

```bash
docker logs codex-qa-api
docker stop codex-qa-api
docker start codex-qa-api
docker rm -f codex-qa-api
```

停止、重启或删除容器会清空 tmpfs，但不会删除镜像或 named volume。删除 `codex-qa-auth` 会销毁登录状态；除非明确要重新认证，否则不要执行：

```text
docker volume rm codex-qa-auth
```

核验只读边界：

```bash
docker inspect codex-qa-api \
  --format 'readonly={{.HostConfig.ReadonlyRootfs}} restart={{.HostConfig.RestartPolicy.Name}}'

docker inspect codex-qa-api \
  --format '{{range .Mounts}}{{println .Type .Name .Source .Destination .RW}}{{end}}'
```

认证卷和 API key 卷的 `RW` 必须为 `false`；图片 bind mount 的 `RW` 也必须为 `false`。

日志只记录 request ID、HTTP method、path、状态码和耗时，不记录请求正文或模型回答。`docker exec` 的输出直接返回当前终端，不进入常驻 CLI 容器的 `docker logs`。

## 11. 构建

重建 token 统计镜像：

```bash
docker build --network=none \
  --tag codex-qa:token-stats \
  /path/to/isolated-ai-cli-gateway

docker tag codex-qa:token-stats codex-qa:minimal
```

重建 API 镜像：

```bash
docker build --network=none \
  -f /path/to/isolated-ai-cli-gateway/Dockerfile.api \
  -t codex-qa:api \
  /path/to/isolated-ai-cli-gateway
```

这两个构建都不挂载认证卷，也不会把 `auth.json` 或 API key 写入镜像。现有容器仍固定引用创建时的 image ID；镜像重建后需要删除并重新创建容器才能切换版本。

注意：当前仓库保存的是 token 统计层和 API 层的构建源码。`codex-qa:base` 与 `codex-qa:minimal-no-token-stats` 是前置镜像，其初始安装和审计过程记录在完整手册中。

## 12. 官方资料

- [Codex non-interactive mode](https://developers.openai.com/codex/non-interactive-mode)
- [Codex CLI reference](https://developers.openai.com/codex/cli/reference)
- [OpenAI Images and vision](https://developers.openai.com/api/docs/guides/images-vision)
- [Docker exec](https://docs.docker.com/reference/cli/docker/container/exec/)
- [Docker tmpfs mounts](https://docs.docker.com/engine/storage/tmpfs/)
- [Docker restart policies](https://docs.docker.com/engine/containers/start-containers-automatically/)
