# Codex QA Docker 镜像说明与使用指南

> 状态快照：2026-08-08。本文档对应本机 Docker Desktop 中已验证的 `codex-qa:base`、`codex-qa:minimal`、`codex-qa:api` 和 `codex-qa-auth`。

## 1. 当前资源

| 资源 | 用途 | 当前状态 |
| --- | --- | --- |
| `codex-qa:base` | Node.js、Git、CA 证书和 Codex CLI 基础镜像 | 已保留，无登录凭据 |
| `codex-qa:minimal` | 默认禁用 bundled skills，并为普通 `codex exec` 输出 token 明细 | 当前默认镜像，无登录凭据 |
| `codex-qa:token-stats` | `codex-qa:minimal` 的同镜像别名 | 已保留 |
| `codex-qa:minimal-no-token-stats` | 加入 token 统计包装层前的回滚镜像 | 已保留，无登录凭据 |
| `codex-qa:api` | 常驻 OpenAI 兼容 HTTP 网关，封装 Responses 与 Chat Completions 文本及本地图片输入接口 | 已构建并通过真实模型及官方 Node/Python SDK 测试，无登录凭据 |
| `codex-qa-auth` | 纯认证 Docker named volume | 已保留，只含 `auth.json` |
| `codex-qa` | 常驻运行容器 | 正在运行，使用当前默认镜像 |

已验证版本和平台：

```text
Codex CLI 0.146.1
Linux/ARM64
node:22-bookworm-slim
```

## 2. 镜像特点

### 2.1 凭据不进入镜像

`codex-qa:base` 和 `codex-qa:minimal` 均不包含登录凭据。认证信息只保存在 Docker named volume `codex-qa-auth` 中，并在运行容器内以只读方式挂载：

```text
codex-qa-auth:/auth:ro
```

容器启动时将 `/auth/auth.json` 复制到内存文件系统 `/codex-home/auth.json`。Codex 只使用内存中的副本，不直接写认证卷。

### 2.2 默认不挂载 Mac 项目或 Codex 目录

标准文本运行命令不使用任何宿主目录 bind mount，因此不会挂载或修改：

- Mac 的 `~/.codex`
- Mac 的项目目录
- Mac 的其他用户配置目录

待检查的代码通过 `docker exec -i` 的 stdin 传入。

使用 API 的本地图片输入时，需要把图片所在的最小宿主目录额外只读挂载到容器内的相同绝对路径。例如把 `/Users/yourname/Pictures/qa` 挂载为同名路径后，请求仍可直接填写 Mac 完整路径。不要为了方便挂载整个用户主目录，也不要挂载 Mac 的 `~/.codex`。

### 2.3 运行状态仅保存在内存

以下路径使用 tmpfs：

```text
/codex-home  256 MiB
/work        128 MiB
/tmp         128 MiB
```

模型缓存、SQLite 数据库、日志和其他运行状态会留在 `/codex-home`，但只在容器本次运行期间存在。停止、重启或删除容器后，tmpfs 内容会消失；再次启动时会从只读认证卷重新复制 `auth.json`。

### 2.4 双层只读约束

- Docker 根文件系统使用 `--read-only`。
- QA 命令使用 `codex exec --sandbox read-only`。
- 只有三个明确声明的 tmpfs 可写。
- 认证卷始终以 `:ro` 挂载。

真实模型调用仍需要网络，因此常驻容器没有配置 `--network none`。

### 2.5 默认禁用 bundled skills

`codex-qa:minimal` 在镜像内包含：

```toml
[skills.bundled]
enabled = false
```

配置位置是 `/etc/codex/config.toml`。已通过 `codex debug prompt-input` 验证：默认 prompt 不包含 bundled skills instruction block。不要在命令行使用 `--config skills.bundled.enabled=true`，否则会临时覆盖该默认值。

### 2.6 默认输出 token 明细

Codex CLI 0.146.1 的普通 `codex exec` 原生只显示一个 blended total。当前 `codex-qa:minimal` 保留原始 CLI 为 `/usr/local/bin/codex-real`，并让 `/usr/local/bin/codex` 在普通 `exec` 模式下内部读取官方 `--json` 事件流，默认输出：

- input tokens 总数
- cached input 和计算得到的 uncached input
- cache-write input
- output tokens 和其中的 reasoning tokens
- input + output 总数
- 与原生 `tokens used` 相同语义的 effective total，即 uncached input + output

交互式 Codex、登录、版本查询等非 `exec` 命令全部直通原始 CLI。显式传入 `--json` 时也会原样输出 JSONL，不经过人类可读渲染。

### 2.7 OpenAI 兼容 API 层

`codex-qa:api` 继承 `codex-qa:minimal`，额外加入一个仅使用 Node.js 标准库的常驻 HTTP 服务。它直接调用镜像内保留的 `/usr/local/bin/codex-real exec --json`，因此不会受到人类可读 token 包装层影响。图片输入直接映射到 Codex CLI 的 `--image` 参数。

API 层不会把请求正文写入日志。每次推理仍使用 `--ephemeral`、`--sandbox read-only`、`--ignore-user-config` 和 `--ignore-rules`；请求和运行状态只进入内存。若使用 JSON Schema，schema 文件仅暂存在 `/tmp` tmpfs，请求结束立即删除。

服务默认要求 Bearer API key。网关 key 不进入镜像，也不应和 Codex 的 `auth.json` 混在一起。推荐将它放进另一个只读 Docker named volume，并只把端口发布到 Mac 回环地址 `127.0.0.1`。

## 3. 创建常驻 QA 容器

确认认证卷存在：

```bash
docker volume inspect codex-qa-auth
```

创建并启动容器：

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

检查状态：

```bash
docker ps --filter 'name=^codex-qa$'
docker exec codex-qa codex --version
docker exec codex-qa codex login status
```

## 4. 执行独立 QA

### 4.1 从文件传入代码

```bash
cat src/example.py | docker exec -i \
  codex-qa \
  codex exec \
    --ephemeral \
    --skip-git-repo-check \
    --sandbox read-only \
    "只分析 stdin 中的代码，报告明确的正确性、边界条件和异常处理问题。"
```

这里的 `cat` 在 Mac 上读取指定文件，但文件内容只通过 stdin 发送；项目目录不会挂载进容器。

### 4.2 直接传入短代码

```bash
printf '%s\n' \
  'def divide(a, b):' \
  '    return a / b' \
| docker exec -i \
    codex-qa \
    codex exec \
      --ephemeral \
      --skip-git-repo-check \
      --sandbox read-only \
      "只分析 stdin 中的代码，简短报告明确问题。"
```

`--ephemeral` 不保存该次会话记录，但 Codex 的模型缓存、数据库和日志仍会暂存在 `/codex-home` tmpfs 中，直到容器停止或被删除。

默认结尾类似：

```text
token usage
input tokens: 12,140 (cached: 9,984; uncached: 2,156; cache write: 0)
output tokens: 40 (reasoning: 0)
total tokens: 12,180 (effective non-cached + output: 2,196)
```

其中 cached、cache write 和 reasoning 都是对应总数字段的组成或细分项，不应再额外相加到 `total tokens`。token 明细写入 stderr，最终回答写入 stdout；使用 `> qa-result.txt 2>&1` 可以一起保存。

需要原始 JSONL 时显式加入：

```bash
docker exec -i codex-qa codex exec --json ...
```

需要临时恢复 Codex 原生的人类可读输出和单一 `tokens used` 时：

```bash
docker exec -e CODEX_QA_TOKEN_STATS=0 -i codex-qa codex exec ...
```

## 5. 交互式使用

```bash
docker exec -it codex-qa \
  codex --sandbox read-only
```

交互进程存活期间会持续保留对话上下文。非 ephemeral 的本地会话状态只会写入 `/codex-home` tmpfs，不会写入认证卷；停止或删除容器后无法恢复。

退出交互界面不会删除常驻容器。

## 6. 管理与清理

停止容器：

```bash
docker stop codex-qa
```

再次启动：

```bash
docker start codex-qa
```

停止后 tmpfs 会被清空；重新启动时启动命令会再次从认证卷复制 `auth.json`。

彻底清除常驻进程和全部临时状态，同时保留镜像与认证：

```bash
docker rm -f codex-qa
```

按第 3 节重新运行 `docker run` 即可得到干净容器。

查看容器主进程日志：

```bash
docker logs codex-qa
```

注意：`docker exec` 的 stdout/stderr 直接返回执行命令的终端，不会进入 `docker logs codex-qa`。当前 PID 1 是 `sleep infinity`，所以容器日志通常为空。需要留存 QA 输出时，应在调用端显式重定向，例如：

```bash
cat src/example.py | docker exec -i codex-qa \
  codex exec --ephemeral --skip-git-repo-check --sandbox read-only \
  "只分析 stdin 中的代码，报告明确问题。" \
  > qa-result.txt 2>&1
```

## 7. 安全核验

检查根文件系统、重启策略和挂载：

```bash
docker inspect codex-qa \
  --format 'running={{.State.Running}} readonly={{.HostConfig.ReadonlyRootfs}} restart={{.HostConfig.RestartPolicy.Name}}'

docker inspect codex-qa \
  --format '{{range .Mounts}}{{println .Type .Name .Destination .RW}}{{end}}'
```

认证挂载应显示：

```text
volume codex-qa-auth /auth false
```

检查认证卷结构，但不要输出 `auth.json` 内容：

```bash
docker run --rm \
  -v codex-qa-auth:/state:ro \
  --entrypoint find \
  codex-qa:minimal \
  /state -maxdepth 2 -printf '%M %p\n'
```

预期只有：

```text
drwxr-xr-x /state
-rw------- /state/auth.json
```

## 8. 认证与镜像的生命周期

- 删除 `codex-qa` 容器不会删除认证卷。
- 删除或重建镜像不会删除认证卷。
- `codex-qa:minimal-no-token-stats` 是未加入统计包装层的回滚标签；它与当前常驻容器使用的默认镜像不是同一个 image ID。
- `docker volume rm codex-qa-auth` 会销毁登录状态，需要重新进行设备码登录；除非明确需要注销或重新认证，否则不要执行。
- 重新认证时应继续使用独立临时 Docker volume，不要复制或挂载 Mac 的 `~/.codex`。
- 升级 Codex CLI 时应构建新镜像并重新验证版本、配置、prompt 和隔离 QA，不要在已登录的运行容器中安装后再 commit。

token 统计层的可重建源码位于：

```text
/path/to/isolated-ai-cli-gateway/Dockerfile
/path/to/isolated-ai-cli-gateway/codex-token-stats.js
```

OpenAI 兼容 API 层的可重建源码位于：

```text
/path/to/isolated-ai-cli-gateway/Dockerfile.api
/path/to/isolated-ai-cli-gateway/codex-openai-api.js
/path/to/isolated-ai-cli-gateway/codex-api-entrypoint.sh
```

它以 `codex-qa:minimal-no-token-stats` 为基础，不读取认证卷。重新构建并更新默认标签：

```bash
docker build --network=none \
  --tag codex-qa:token-stats \
  /path/to/isolated-ai-cli-gateway

docker tag codex-qa:token-stats codex-qa:minimal
```

已有容器仍固定引用创建时的 image ID；需要删除并按第 3 节重建容器，才能切换到更新后的镜像。

重新构建 API 镜像：

```bash
docker build --network=none \
  -f /path/to/isolated-ai-cli-gateway/Dockerfile.api \
  -t codex-qa:api \
  /path/to/isolated-ai-cli-gateway
```

该构建只读取 `codex-qa:minimal` 和上述源码，不挂载认证卷，也不会把任何 API key 或 `auth.json` 写入镜像。

## 9. 已知提示

- 环境中未单独安装系统 bubblewrap 时，Codex 会提示改用 bundled bubblewrap；已验证不会阻止只读 QA。
- 偶尔可能出现模型列表刷新超时；若最终模型调用成功且命令退出码为 `0`，该提示通常不影响本次结果。若连续失败，再检查 Docker 网络、认证状态和服务可用性。
- token 明细包装层通过 `--json` 获取精确字段，因此普通 `exec` 使用紧凑渲染，不再显示原生 human-output 的完整启动标题栏；最终回答、错误、已完成的工具事件和 usage 仍会显示。需要原生标题栏时使用 `CODEX_QA_TOKEN_STATS=0`。
- 常驻容器节省的是容器创建和初始化开销；每次 `docker exec` 仍会启动一个新的 Codex 进程。
- `--restart unless-stopped` 会让 Docker Desktop 重启后自动拉起容器；手动执行 `docker stop codex-qa` 后不会立刻自动重启。

## 10. 参考文档

- [Docker：在运行中的容器内执行命令](https://docs.docker.com/reference/cli/docker/container/exec/)
- [Docker：tmpfs mounts](https://docs.docker.com/engine/storage/tmpfs/)
- [Docker：自动启动容器](https://docs.docker.com/engine/containers/start-containers-automatically/)
- [OpenAI Codex：Non-interactive mode](https://developers.openai.com/codex/non-interactive-mode)
- [OpenAI Codex：Authentication](https://developers.openai.com/codex/auth)
- [OpenAI Codex issue：普通 exec 输出 token 明细的上游增强请求](https://github.com/openai/codex/issues/29272)
- [OpenAI API：Chat Completions](https://developers.openai.com/api/reference/resources/chat)
- [OpenAI API：Responses streaming events](https://platform.openai.com/docs/api-reference/responses-streaming/response/refusal/delta)
- [OpenAI API：Models](https://platform.openai.com/docs/api-reference/models/object)
- [OpenAI 官方 OpenAPI specification](https://github.com/openai/openai-openapi)

## 11. OpenAI 兼容 API 使用指南

### 11.1 兼容接口

| 接口 | 当前行为 |
| --- | --- |
| `GET /healthz` | 健康检查，不需要 Bearer key |
| `GET /v1/models` | 从当前 Codex 模型目录返回可见模型 |
| `GET /v1/models/{model}` | 返回 OpenAI 风格 model object |
| `POST /v1/responses` | 文本和本地图片输入 Responses API，支持普通 JSON 与 SSE |
| `GET /v1/responses/{id}` | 读取本次容器生命周期内存中的 response |
| `DELETE /v1/responses/{id}` | 删除内存中的 response |
| `POST /v1/chat/completions` | 文本和本地图片输入 Chat Completions API，支持普通 JSON 与 SSE |

响应包含 OpenAI 风格 ID、object、choices/output、finish reason、usage、错误体和 `x-request-id`。usage 映射包含：

- input/prompt tokens
- cached input tokens
- cache-write input tokens
- output/completion tokens
- reasoning tokens
- total tokens

已用官方最新 Node SDK 和 Python SDK 验证：客户端只需要把 `baseURL`/`base_url` 改为本机地址，`responses.create()` 和 `chat.completions.create()` 的普通调用及流式迭代均可解析。

### 11.2 创建独立 API key volume

创建 volume：

```bash
docker volume create codex-qa-api-key
```

在 volume 内生成 256-bit 随机 key，不写入 Mac 文件：

```bash
docker run --rm \
  -v codex-qa-api-key:/key \
  --entrypoint sh \
  codex-qa:api \
  -c 'umask 077; od -An -N32 -tx1 /dev/urandom | tr -d " \n" > /key/api-key'
```

按需显示 key，供客户端设置；不要把输出提交到仓库或聊天记录：

```bash
docker run --rm \
  -v codex-qa-api-key:/key:ro \
  --entrypoint sh \
  codex-qa:api \
  -c 'cat /key/api-key'
```

### 11.3 创建常驻 API 容器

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
  --mount type=bind,src=/Users/yourname/Pictures/qa,dst=/Users/yourname/Pictures/qa,readonly \
  -p 127.0.0.1:8000:8000 \
  codex-qa:api
```

其中图片目录的 bind mount 是可选的；不需要图片输入时删除该行。需要图片时遵循两条规则：

- 只挂载实际存放待分析图片的最小目录，并使用 `readonly`。
- `src` 与 `dst` 使用完全相同的绝对路径，这样请求里的 Mac 完整路径在容器内仍然有效。

两个持久卷始终只读：

- `codex-qa-auth:/auth:ro`：只含 Codex `auth.json`
- `codex-qa-api-key:/api-key:ro`：只含网关 Bearer key

端口只监听 Mac 回环地址；同一局域网或公网不能直接访问。不要把发布参数改成 `-p 8000:8000`，除非已经另外配置防火墙、TLS、访问控制和限流。

检查：

```bash
docker ps --filter 'name=^codex-qa-api$'
curl http://127.0.0.1:8000/healthz

docker inspect codex-qa-api \
  --format '{{range .Mounts}}{{println .Type .Name .Destination .RW}}{{end}}'
```

挂载检查中两个 named volume 的 `RW` 应为 `false`。启用图片输入时还会出现一个 `Type=bind` 的图片目录，`RW` 同样必须为 `false`。

### 11.4 curl 调用 Responses API

先只在当前 shell 中读取 key：

```bash
export CODEX_QA_LOCAL_API_KEY="$(docker run --rm \
  -v codex-qa-api-key:/key:ro \
  --entrypoint sh \
  codex-qa:api \
  -c 'cat /key/api-key')"
```

普通请求：

```bash
curl http://127.0.0.1:8000/v1/responses \
  -H "Authorization: Bearer $CODEX_QA_LOCAL_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "gpt-5.6-sol",
    "input": "检查这段 Python 代码的明确问题：def divide(a, b): return a / b"
  }'
```

SSE 请求：

```bash
curl -N http://127.0.0.1:8000/v1/responses \
  -H "Authorization: Bearer $CODEX_QA_LOCAL_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "gpt-5.6-sol",
    "input": "只回复 hello",
    "stream": true
  }'
```

本地图片请求。`image_url` 在这里是网关扩展：填写容器可见的绝对路径，而不是网络 URL：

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

也接受正确编码的 `file:///Users/yourname/Pictures/qa/example.png`。不支持 `http://`、`https://`、Data URL、Base64 或 OpenAI `file_id`。

### 11.5 curl 调用 Chat Completions API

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

Chat Completions 图片请求：

```bash
curl http://127.0.0.1:8000/v1/chat/completions \
  -H "Authorization: Bearer $CODEX_QA_LOCAL_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "gpt-5.6-sol",
    "messages": [{
      "role": "user",
      "content": [
        {"type": "text", "text": "图片里最明显的内容是什么？"},
        {"type": "image_url", "image_url": {"url": "/Users/yourname/Pictures/qa/example.png"}}
      ]
    }]
  }'
```

流式 Chat Completions 使用 `"stream": true`。若还要最后一个 usage chunk，加入：

```json
"stream_options": {"include_usage": true}
```

### 11.6 官方 Python SDK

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

vision = client.responses.create(
    model="gpt-5.6-sol",
    input=[{
        "role": "user",
        "content": [
            {"type": "input_text", "text": "描述这张图片。"},
            {"type": "input_image", "image_url": "/Users/yourname/Pictures/qa/example.png"},
        ],
    }],
)
print(vision.output_text)

chat = client.chat.completions.create(
    model="gpt-5.6-sol",
    messages=[{"role": "user", "content": "只回复 CHAT_OK"}],
)
print(chat.choices[0].message.content)
```

### 11.7 官方 Node.js SDK

```javascript
import OpenAI from "openai";

const client = new OpenAI({
  apiKey: process.env.CODEX_QA_LOCAL_API_KEY,
  baseURL: "http://127.0.0.1:8000/v1",
});

const response = await client.responses.create({
  model: "gpt-5.6-sol",
  input: "只回复 API_OK",
});

console.log(response.output_text);
console.log(response.usage);

const vision = await client.responses.create({
  model: "gpt-5.6-sol",
  input: [{
    role: "user",
    content: [
      { type: "input_text", text: "描述这张图片。" },
      { type: "input_image", image_url: "/Users/yourname/Pictures/qa/example.png" },
    ],
  }],
});

console.log(vision.output_text);
```

### 11.8 支持的请求能力

- 纯文本 Responses input 和 Chat messages
- Responses `input_image.image_url` 本地绝对路径图片输入
- Chat `image_url.url` 本地绝对路径图片输入
- 多张本地图片；按请求顺序映射为多个 Codex `--image`
- `system`、`developer`、`user`、`assistant` 等文本角色
- `reasoning.effort` / `reasoning_effort`
- `text.verbosity` / `verbosity`
- Responses `text.format` 和 Chat `response_format` 的 `text`、`json_object`、`json_schema`
- `previous_response_id` 的容器内短期衔接
- Responses 与 Chat Completions SSE 外形
- 默认一个 choice
- OpenAI 风格 Bearer 验证、错误体和 request ID

JSON Schema 会映射到 Codex CLI 的 `--output-schema`。`previous_response_id` 依赖网关内存中的历史：默认最多 128 个 response、保留一小时；停止或重启容器后全部消失。历史 response 关联的图片只保存路径，不保存图片内容；后续调用时原文件及只读挂载必须仍然存在。

可调环境变量包括：

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `CODEX_API_PORT` | `8000` | 容器内监听端口 |
| `CODEX_API_DEFAULT_MODEL` | `gpt-5.6-sol` | `model=codex` 时映射到的模型 |
| `CODEX_API_MAX_CONCURRENCY` | `2` | 同时运行的 Codex 进程数 |
| `CODEX_API_MAX_QUEUE` | `32` | 等待队列上限 |
| `CODEX_API_REQUEST_TIMEOUT_MS` | `900000` | 单请求超时 |
| `CODEX_API_MAX_BODY_BYTES` | `1048576` | JSON 请求体上限 |
| `CODEX_API_RESPONSE_STORE_LIMIT` | `128` | 内存 response 上限；设 `0` 禁用 |
| `CODEX_API_RESPONSE_STORE_TTL_MS` | `3600000` | 内存 response 保留时间 |

### 11.9 必须知道的兼容边界

这是面向文本输出和本地图片输入的高兼容适配层，不是 OpenAI Platform API 的逐功能克隆：

- 底层是 Codex coding agent 和 ChatGPT/Codex 登录态，不是把请求直接转发给 OpenAI Platform API；模型系统指令、工具环境、配额和服务语义可能不同。
- 图片仅支持容器可见的本地绝对路径或 `file://` 路径；不支持网络图片、Base64/Data URL、OpenAI Files API `file_id`、图片输出、音频或普通文件输入。
- 非默认 `temperature`、`top_p`、`service_tier` 和 truncation 会返回 OpenAI 风格 `400`，不会静默忽略。
- `max_output_tokens` / `max_completion_tokens` 目前映射为软提示，不是底层硬截断。
- Codex CLI 0.146.1 的 JSONL 只在 agent message 完成时提供文本，因此 SSE 的事件和 chunk 格式兼容，但文本 delta 会在生成结束时一次性到达，不是真正逐 token 低延迟流。
- 网关不会执行客户端声明的 function tools；传入非空 `tools` 会明确返回 `unsupported_parameter`。
- 不要把它作为未经评估的公网、多租户或商业 OpenAI API 替代服务。ChatGPT/Codex 认证的使用范围、额度、稳定性和政策边界仍以对应账户和 OpenAI 条款为准。

因此，对只使用文本生成、本地图片理解、标准 SDK、普通/流式响应和 usage 的现有客户端，通常只改 base URL 并增加图片目录只读挂载即可；依赖网络图片、文件上传、图片生成、工具调用、音频、后台任务或真正 token streaming 的客户端不能视为无差别替换。

### 11.10 管理 API 容器

```bash
docker logs codex-qa-api
docker stop codex-qa-api
docker start codex-qa-api
docker rm -f codex-qa-api
```

日志只记录 request ID、HTTP method、path、status 和耗时，不记录请求正文或模型回答。停止或删除容器会清空 `/codex-home`、`/work`、`/tmp` 和内存 response；`codex-qa-auth` 与 `codex-qa-api-key` 两个 named volume 不受影响。
