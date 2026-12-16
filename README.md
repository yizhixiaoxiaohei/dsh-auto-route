# dsh-auto-route

零 token 启发式自动模型路由（DeepSeek Harness / DSH 插件）。

按消息难度把请求自动分到不同档位（trivial / weak / strong / grok / vision），每档一条「候选链」，链上按顺序取第一个健康的 provider；某个 provider 欠费 / 挂掉时自动顺延到下一个，全程不额外消耗 token 分类。用户手动在模型选择器里选模型时，路由自动让路、永久停止接管该会话。

## 特性

- **零 token 分类**：纯本地正则 + 长度 + 附件类型启发式打分，不调用 LLM 分类，不烧 token。
- **五档候选链**：`trivial`（寒暄/极短）、`weak`（日常）、`strong`（代码/重构/报错排查）、`grok`（财务/法律/医疗/长文档）、`vision`（图片）。
- **多 provider 容灾**：每档一条链，按顺序取第一个健康的；余额耗尽或请求失败立即冷却该 provider 并顺延，同一条消息后续 step 也会按最新健康度重新挑。
- **主动探针**：对有 `baseURL` 的 provider（如 OpenRouter / TeleAI）发 8-token 的 `ping`，周期判断可用性与余额；原生 provider（如 `deepseek-account`）无探针，交由 `llm/retry` 事件判定。
- **用户让路（最高优先级）**：任何显式选模型都会被识别并让路——模型选择器 / `/model` 命令 / 其他插件调用 `model.select`（直接监听会话 `model/selection` 事件，本插件自己的切换会被排除）；即使所选模型恰好等于当前路由、或只改了 reasoning effort 也会锁定。恢复 / 分叉 / 重建的旧会话若已有模型选择记录，同样视为用户选择、不再自动切换。只有从未记录过模型选择的空白新会话才会自动路由。锁定后本会话永久不再切换模型。
- **切换通知**：发生故障转移时，注入官方同款 `[model changed: …]` 提示，交接边界清晰。

## 安装

把本目录链接 / 复制进 DSH 的插件目录，或打包成 npm bundle 安装（`dsh.bundle.patch` 指向 `./cordis.patch.yml`）。装载后在 DSH 里启用即可，配置在 `cordis.patch.yml` 顶部 `config:` 下。

## 配置

全部在 `cordis.patch.yml` 的 `dsh-auto-route` 条目 `config:` 下。

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `threshold` | `1` | `classifyScore >= threshold` 判为 strong |
| `trivialScore` | `-2` | `classifyScore <= trivialScore` 判为 trivial |
| `probeIntervalMs` | `600000` | 探针周期（10 分钟） |
| `probeTimeoutMs` | `10000` | 单次探针超时 |
| `cooldownMs` | `900000` | 失败后冷却时长（15 分钟） |
| `lockResumedSessions` | `true` | 恢复/分叉/重建的旧会话若已有模型选择记录，直接锁定不再自动路由；设为 `false` 则旧会话继续参与自动路由 |
| `credentialsPath` | `~/.dsh/.credentials.yaml` | DSH 凭据文件路径，provider 的 `apiKeyEnv` 从这里读值（也接受同名进程环境变量） |
| `providers` | `{}` | 探针参数：`name -> { baseURL, apiKeyEnv, probeModel }` |
| `chains` | `{}` | 档位候选链，见下 |

### `providers`

只有带 `baseURL` 的 provider 会被主动探测（探针直接 `POST {baseURL}/chat/completions`）。`apiKeyEnv` 是凭据文件里的键名；`probeModel` 是探针用的廉价模型。

```yaml
providers:
  openrouter:
    baseURL: https://openrouter.ai/api/v1
    apiKeyEnv: OPENROUTER_API_KEY
    probeModel: x-ai/grok-4.3
  teleai:
    baseURL: https://api-maas.teleai.com.cn/v1
    apiKeyEnv: TELEAI_API_KEY
    probeModel: Xing4.0-29B-A4B
```

原生 provider（如 `deepseek-account`）没有 `baseURL`，不主动探测，故障靠 `llm/retry` 事件判冷却。

### `chains`

每档一条候选链，元素为 `{ provider, model, effort }`，`effort` 可选（映射到 `reasoningEffort`）。按顺序取第一个健康的，全挂则仍取第一个硬试。

```yaml
chains:
  trivial:
    - provider: teleai
      model: Xing4.0-29B-A4B
    - provider: deepseek-account
      model: deepseek-flash
      effort: low
  weak:
    - provider: teleai
      model: Xing4.1-Preview
    - provider: deepseek-account
      model: deepseek-flash
      effort: low
  strong:
    - provider: deepseek-account
      model: deepseek-v4-pro
      effort: high
    - provider: openrouter
      model: openai/gpt-6.1-terra
  grok:
    - provider: openrouter
      model: x-ai/grok-4.7
    - provider: openrouter
      model: google/gemini-4-neon
  vision:
    - provider: openrouter
      model: x-ai/grok-4.7
    - provider: openrouter
      model: google/gemini-4-neon
```

未配置 `chains` 时，回退到旧的单档字段（`weakProvider/weakModel/…`、`strongProvider/strongModel/…` 等）自动组装，保证向后兼容。

## 分档规则

- **vision**：消息含图片附件。
- **grok**：消息含文件/文档附件，或命中财务/法律/医疗/金融等专业领域关键词。
- **strong**：`classifyScore >= threshold`（长文本、代码块、报错词、重构/实现/测试等工程词、多条目列表都加分）。
- **trivial**：`classifyScore <= trivialScore`（纯寒暄、纯标点、极短句减分）。
- **weak**：其余。

## 工作原理

1. 用户消息入队时，`agent/inbox/inserted` 里分类得档位，`pickRoute` 选出该档第一个健康候选。
2. `agent/request`（prepend）在最终生效前覆盖 `provider` / `model` / `reasoningEffort`；每步都按当前健康度重挑一次，同一条消息中途 provider 挂了也能顺延。
3. `llm/retry` 事件把失败 provider 立即冷却，`classifyFailure` 归类 quota / auth / unavailable。
4. 探针周期刷新健康度；`agent/pre-step` 在真实切换时注入 `[model changed: …]` 通知；`system-prompt/assemble` 同步 `{provider}` `{model}` 变量。
5. 用户手动选模型（`session/event` 的 `model/selection`，非本插件写入）→ 立即置 `userOverride`，该会话永久停止接管；恢复 / 分叉的旧会话在创建时若已有模型选择记录（`lockResumedSessions` 默认 `true`），同样直接锁定；`agent/inbox/inserted` 与 `agent/pre-step` 里的投影 `pending` 对比作为兜底。插件自身的 `select()` 用 `selfSelecting` 标记屏蔽，不会被误判成用户接管。

## License

MIT
