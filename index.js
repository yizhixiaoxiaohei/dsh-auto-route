/**
 * dsh-auto-route — 零 token 启发式自动模型路由 + 多模型故障转移（本地 0.2.1-rc.x 适配版）
 *
 * 机制（依据本机 DSH 0.2.1-rc.3 源码）：
 * - 每条真人用户消息入队时（agent/inbox/inserted，先于 prompt 组装）用
 *   零 token 启发式分类，决定「任务档位」。
 * - 每个档位对应一条**候选链**（chain）：按优先级排列 [{provider, model, effort}]。
 *   选链里第一个「健康」的候选；某个 provider 挂了/余额没了 → 打冷却，自动顺延下一个。
 * - 健康度来源两层：
 *   1) llm/retry 事件（provider + failure）→ 真实请求失败立即冷却该 provider；
 *   2) 后台主动探针（每 probeIntervalMs 一次，1~8 token 的 ping 请求）→ 提前发现
 *      余额耗尽 / key 失效 / 服务不可用，不用等用户踩坑。
 * - agent/request 监听器以 {prepend:true} 插到队头（最外层），对 next()
 *   返回值做最终覆盖，击败控制器 installModelSelection 的旧快照覆盖。
 * - agent/pre-step 监听器（prepend）在模型变化时追加上官方同款
 *   [model changed: ...] 会话通知。
 * - 用户手动在界面选择模型（modelSelection 投影 pending 非空）→ 立即让路，
 *   本会话永久停止自动路由（尊重用户显式接管）。
 * - 非真人输入（工具结果、合成注入、子 agent 委托等）不参与分类；
 *   真人输入 = source.kind 'user'（GUI 输入）或 'user-rpc'（外部 RPC 注入）。
 *
 * 档位（默认四档）：trivial（寒暄）/ weak（日常）/ strong（代码与难任务）/
 *                   grok（文件附件 + 金融法律医疗）/ vision（图片）
 */
import { randomUUID } from 'node:crypto'
import { writeFileSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-auto-route'

/**
 * 配置默认值。不 import schemastery：插件目录解析不到 host 包，
 * import 会失败导致 cordis fiber 永远不启动（fiberPhase null）。
 * 实际配置由 cordis.patch.yml 顶层条目传入 apply(ctx, config)。
 */
const DEFAULTS = {
  enabled: true,
  /** 分类得分 >= threshold 时路由到 strong。 */
  threshold: 1,
  /** 分类得分 <= trivialScore 时路由到 trivial。 */
  trivialScore: -2,
  /** DSH 凭据文件（provider apiKeyEnv 的值来源；探针用）。 */
  credentialsPath: join(homedir(), '.dsh', '.credentials.yaml'),
  /** 后台探针周期（毫秒），默认 10 分钟。 */
  probeIntervalMs: 600000,
  /** 单次探针超时。 */
  probeTimeoutMs: 10000,
  /** 失败后的冷却时长（毫秒），默认 15 分钟。 */
  cooldownMs: 900000,
  /** provider 探针参数：name -> { baseURL, apiKeyEnv, probeModel } */
  providers: {},
  /** 档位 -> 候选链：[{ provider, model, effort }] */
  chains: {},
  // ---- 旧的单档字段，作为 chains 缺省时的兼容回退 ----
  trivialProvider: undefined,
  trivialModel: undefined,
  trivialEffort: undefined,
  weakProvider: 'deepseek-account',
  weakModel: 'deepseek-flash',
  weakEffort: 'low',
  strongProvider: 'deepseek-account',
  strongModel: 'deepseek-v4-pro',
  strongEffort: undefined,
  grokProvider: 'openrouter',
  grokModel: 'x-ai/grok-4.7',
  grokEffort: undefined,
}

/** 合并 cordis.patch.yml 传入的 config 与默认值。 */
function resolveConfig(raw) {
  const cfg = Object.assign({}, DEFAULTS)
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(DEFAULTS)) {
      if (key in raw) cfg[key] = raw[key]
    }
  }
  return cfg
}

/** 归一化一个候选 {provider, model, effort}。 */
function candidate(provider, model, effort) {
  if (!provider || !model) return undefined
  return { provider, model, ...(effort === undefined || effort === null ? {} : { reasoningEffort: effort }) }
}

/** 把旧字段组装成 chains（无 chains 配置时使用）。 */
function legacyChains(config) {
  const trivial = config.trivialModel
    ? candidate(config.trivialProvider ?? config.weakProvider, config.trivialModel, config.trivialEffort)
    : candidate(config.weakProvider, config.weakModel, config.weakEffort)
  const weak = candidate(config.weakProvider, config.weakModel, config.weakEffort)
  const strong = candidate(config.strongProvider, config.strongModel, config.strongEffort)
  const grok = candidate(config.grokProvider, config.grokModel, config.grokEffort)
  const dedupe = (arr) => arr.filter((item, i) => item && arr.findIndex((x) => x && x.provider === item.provider && x.model === item.model) === i)
  return {
    trivial: dedupe([trivial, weak]),
    weak: dedupe([weak]),
    strong: dedupe([strong, weak]),
    grok: dedupe([grok, strong, weak]),
    vision: dedupe([grok, strong, weak]),
  }
}

/** 归一化用户配置的 chains。 */
function normalizeChains(config) {
  const raw = config.chains && typeof config.chains === 'object' ? config.chains : {}
  const out = {}
  const classes = ['trivial', 'weak', 'strong', 'grok', 'vision']
  const fallback = legacyChains(config)
  for (const cls of classes) {
    const list = Array.isArray(raw[cls]) ? raw[cls] : undefined
    if (!list) {
      out[cls] = fallback[cls]
      continue
    }
    const norm = list
      .map((entry) => entry && candidate(entry.provider, entry.model, entry.effort))
      .filter(Boolean)
    out[cls] = norm.length > 0 ? norm : fallback[cls]
  }
  // 兼容自定义档位名
  for (const key of Object.keys(raw)) {
    if (out[key]) continue
    const list = Array.isArray(raw[key]) ? raw[key] : []
    out[key] = list.map((entry) => entry && candidate(entry.provider, entry.model, entry.effort)).filter(Boolean)
  }
  return out
}

/** 提取消息纯文本（兼容 string / content blocks）。 */
function extractText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      out += block.text + '\n'
    }
  }
  return out
}

/** 检测图片附件（→ vision 档）。 */
function hasImageAttachment(content) {
  if (!Array.isArray(content)) return false
  return content.some((block) => block && typeof block === 'object'
    && (block.type === 'image' || block.type === 'image_url'))
}

/** 检测文件/文档附件（Flash/v4-pro 不收文件，Grok 收）。 */
function hasFileAttachment(content) {
  if (!Array.isArray(content)) return false
  return content.some((block) => block && typeof block === 'object'
    && (block.type === 'file' || block.type === 'attachment'))
}

/** 专业领域关键词（多模态/长文档交给 Grok）。 */
function needsGrok(text, content) {
  if (hasFileAttachment(content)) return true
  if (/(财务|会计|财报|审计|报税|税务|发票|记账|资产负债表|利润表|现金流量|预算|报销|合同|协议|诉讼|律师|法条|法规|违约|侵权|仲裁|判决|条款|医疗|病历|诊断|症状|用药|处方|体检|疾病|临床|病理|金融|股票|基金|证券|投资|行情|汇率|利率|宏观|货币政策|通胀|估值|市值|经济学)/.test(text)) return true
  return false
}

/** 零 token 启发式打分。正分偏复杂任务，负分偏轻量任务。 */
function classifyScore(text) {
  const len = text.length
  let score = 0

  if (len > 800) score += 4
  else if (len > 400) score += 3
  else if (len > 200) score += 1
  else if (len < 40) score -= 1

  if (/```|(^|\n)\s*(def |class |import |from \w+ import|function\s+\w+\s*\(|const \w+\s*=|let \w+\s*=|var \w+\s*=|<[\w-]+[ >])/m.test(text)) score += 3

  if (/error|exception|traceback|failed|failure|bug|debug|报错|错误|失败|不行|不能|无法|崩了|坏了|卡住|卡死|修复|排查|怎么修|怎么回事|出问题/i.test(text)) score += 2

  if (/重构|架构|设计|实现|开发|编写|写一个|写个|写一|做一个|做个|做一|优化|性能|分析|对比|评估|规划|方案|项目|代码|多文件|整个|全库|review|评审|改造|迁移|升级|部署|发布|测试用例|单元测试/i.test(text)) score += 2

  const numbered = (text.match(/(?:^|\n)\s*(?:\d{1,2}\s*[.、)]|[一二三四五六七八九十]+\s*[、.])/g) ?? []).length
  if (numbered >= 2) score += 2

  const trimmed = text.trim()

  if (len < 40 && /^(你好|您好|嗨|哈喽|hi|hello|在吗|在不在|在么|早上好|中午好|下午好|晚上好|晚安|早安|谢谢|多谢|感谢|ok|嗯|哦|好|好的|行|可以)$/iu.test(trimmed)) score -= 3
  if (len < 400 && /翻译|translate/i.test(trimmed)) score -= 1
  if (len < 200 && /^(什么|啥|谁|哪|多少|几点|几号|为什么|是什么意思|是什么|怎么读|怎么念)/.test(trimmed)) score -= 1
  if (len < 60 && /^[\s?？!！。.~～…]*$/.test(trimmed)) score -= 2

  return score
}

/** 判定消息属于哪个档位。 */
function classifyTier(config, text, content) {
  if (hasImageAttachment(content)) return 'vision'
  if (needsGrok(text, content)) return 'grok'
  let score = classifyScore(text)
  if (score >= config.threshold) return 'strong'
  if (score <= config.trivialScore) return 'trivial'
  return 'weak'
}

/** 官方同款模型切换通知（source.kind = 'model-selection', form = 'notice'）。 */
function switchNotice(previous, route, reason) {
  const from = previous.provider === route.provider ? previous.model : `${previous.provider}/${previous.model}`
  const to = previous.provider === route.provider ? route.model : `${route.provider}/${route.model}`
  const summary = `auto-route ${from} → ${to}${reason ? ` (${reason})` : ''}`.slice(0, 120)
  return {
    id: randomUUID(),
    role: 'user',
    content: [{
      type: 'text',
      text: `[model changed: assistant turns above this point were generated by ${from}; the session continues with ${to}]`,
    }],
    source: {
      kind: 'model-selection',
      form: 'notice',
      summary,
    },
  }
}

function sameRoute(left, right) {
  return left.provider === right.provider && left.model === right.model
}

/** 从 DSH 凭据文件里读一个 apiKeyEnv 的值（也接受进程环境变量）。 */
function readCredential(credentialsPath, keyName) {
  if (!keyName) return undefined
  if (process.env[keyName]) return process.env[keyName]
  try {
    const text = readFileSync(credentialsPath, 'utf8')
    const match = new RegExp(`^\\s*${keyName}\\s*:\\s*(\\S+)\\s*$`, 'm').exec(text)
    return match ? match[1] : undefined
  } catch {
    return undefined
  }
}

/** 把失败信息归类：quota / auth / unavailable / unknown。 */
function classifyFailure(failure) {
  const text = [
    typeof failure === 'string' ? failure : '',
    failure?.code, failure?.kind, failure?.type, failure?.status, failure?.message,
    failure?.cause?.code, failure?.cause?.message,
    failure?.error?.code, failure?.error?.message, failure?.error?.status,
  ].filter((v) => v !== undefined && v !== null).join(' ').toLowerCase()

  if (/quota|balance|insufficient|credit|billing|欠费|余额|额度/.test(text)) return 'quota'
  if (/\b401\b|\b403\b|unauthor|invalid[ _-]?api[ _-]?key|api key|forbidden|authentication/.test(text)) return 'auth'
  if (/\b402\b|\b429\b|rate[ _-]?limit|too many requests|overloaded/.test(text)) return 'quota'
  if (/\b5\d\d\b|timeout|timed out|econn|enotfound|network|unavailable|socket/.test(text)) return 'unavailable'
  return 'unknown'
}

/**
 * Cordis 插件入口。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} config 已套默认值的配置
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  // 加载探针：DSH 启动加载本插件时落一个 marker 文件（排障用，可删）
  try { writeFileSync(join(fileURLToPath(new URL('.', import.meta.url)), 'LOADED.marker'), new Date().toISOString()) } catch {}

  if (!config.enabled) return () => {}

  const chains = normalizeChains(config)
  const providerConfig = config.providers && typeof config.providers === 'object' ? config.providers : {}

  /** provider -> { ok, until, reason, at } ；缺省视为健康 */
  const health = new Map()
  const healthOf = (provider) => health.get(provider)
  const isHealthy = (provider) => {
    const entry = healthOf(provider)
    if (!entry) return true
    if (entry.ok) return true
    return entry.until !== undefined && Date.now() >= entry.until
  }
  const markUnhealthy = (provider, reason) => {
    if (!provider) return
    health.set(provider, { ok: false, reason, at: Date.now(), until: Date.now() + config.cooldownMs })
  }
  const markHealthy = (provider) => {
    if (!provider) return
    health.set(provider, { ok: true, at: Date.now(), until: undefined })
  }

  /** 选链里第一个健康候选；全挂则仍返回第一个（至少能试）。 */
  const pickRoute = (cls) => {
    const list = chains[cls] ?? chains.weak ?? []
    if (list.length === 0) return undefined
    const chosen = list.find((entry) => isHealthy(entry.provider))
    const route = chosen ?? list[0]
    return { route, degraded: chosen === undefined }
  }

  /** 主动探针：用 1~8 token 的 ping 判断 provider 是否可用 / 余额是否耗尽。 */
  const probeProvider = async (provider) => {
    const pcfg = providerConfig[provider]
    if (!pcfg || !pcfg.baseURL) {
      markHealthy(provider) // 原生 provider（如 deepseek-account）无探针，交由 llm/retry 判定
      return
    }
    const key = readCredential(config.credentialsPath, pcfg.apiKeyEnv)
    if (!key) {
      markUnhealthy(provider, 'no-credential')
      return
    }
    const model = pcfg.probeModel ?? (chains.weak ?? []).find((c) => c.provider === provider)?.model
      ?? (chains.strong ?? []).find((c) => c.provider === provider)?.model
    if (!model) {
      markHealthy(provider)
      return
    }
    const base = String(pcfg.baseURL).replace(/\/+$/, '')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), config.probeTimeoutMs)
    try {
      const response = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 8,
          stream: false,
        }),
        signal: controller.signal,
      })
      if (response.ok) {
        markHealthy(provider)
        return
      }
      let detail = ''
      try { detail = (await response.text()).slice(0, 400) } catch {}
      markUnhealthy(provider, `${classifyFailure(`${response.status} ${detail}`)}:${response.status}`)
    } catch (error) {
      markUnhealthy(provider, `unavailable:${String(error?.name ?? error).slice(0, 40)}`)
    } finally {
      clearTimeout(timer)
    }
  }

  const probeAll = async () => {
    for (const provider of Object.keys(providerConfig)) {
      try { await probeProvider(provider) } catch {}
    }
  }

  // 真实请求失败（重试事件）→ 立即给该 provider 打冷却
  ctx.on('llm/retry', (payload) => {
    const provider = payload?.provider
    if (!provider) return
    markUnhealthy(provider, classifyFailure(payload?.failure))
  })

  // 启动后立刻探一次，此后按周期探（不阻塞会话）
  let probeTimer
  try {
    probeAll()
    probeTimer = setInterval(() => { probeAll() }, Math.max(60000, Number(config.probeIntervalMs) || 600000))
    if (typeof probeTimer.unref === 'function') probeTimer.unref()
  } catch {}

  /** agentId -> { tier, route, degraded, userOverride } */
  const states = new Map()

  ctx.on('agent/disposed', ({ agent }) => {
    states.delete(agent?.id)
  })

  ctx.on('agent/created', ({ agent }) => {
    const state = { tier: undefined, route: undefined, degraded: false, userOverride: false }
    states.set(agent.id, state)

    // 1) 真人用户消息入队时分类（inbox/inserted 先于 assemble 与 pre-step）
    agent.ctx.on('agent/inbox/inserted', ({ message }) => {
      if (state.userOverride) return
      if (!message || message.role !== 'user') return
      if (message.source?.kind !== 'user' && message.source?.kind !== 'user-rpc') return
      const text = extractText(message.content)
      const tier = classifyTier(config, text, message.content)
      const picked = pickRoute(tier)
      if (!picked) return
      state.tier = tier
      state.route = picked.route
      state.degraded = picked.degraded
    })

    // 2) 请求配置最终覆盖（prepend = 队头最外层，修改最终生效）
    agent.ctx.on('agent/request', async (_payload, next) => {
      const resolved = await next()
      if (state.userOverride) return resolved
      // 每步都按当前健康度重新挑一次：同一条消息后续 step 遇到 provider 挂了也能顺延
      if (state.tier !== undefined) {
        const picked = pickRoute(state.tier)
        if (picked) {
          state.route = picked.route
          state.degraded = picked.degraded
        }
      }
      if (state.route === undefined) return resolved
      const { reasoningEffort: _inheritedEffort, ...withoutInheritedEffort } = resolved
      return {
        ...withoutInheritedEffort,
        provider: state.route.provider,
        model: state.route.model,
        ...(state.route.reasoningEffort === undefined ? {} : { reasoningEffort: state.route.reasoningEffort }),
      }
    }, { prepend: true })

    // 3) 切换通知 + 用户手动选择让路（prepend 保证最终 decision 含我们的 notice）
    agent.ctx.on('agent/pre-step', async (payload, next) => {
      const { agent: subject, messages, signal, step } = payload
      const decision = await next()
      if (decision.kind === 'reject' || signal.aborted) return decision

      try {
        const projection = ctx.sessionProjections?.stateOf?.(subject.session, 'modelSelection')
        if (projection && projection.pending !== null && projection.pending !== undefined) {
          state.userOverride = true
          return decision
        }
      } catch {}

      if (state.userOverride || state.route === undefined) return decision
      if (decision.kind === 'reject' || signal?.aborted) return decision
      if (decision.messages.length === 0 && (step === 1 || messages.length > 0)) return decision

      const previous = subject.session.requestHeader()?.config
      if (previous === undefined || sameRoute(previous, state.route)) return decision
      const reason = state.degraded ? 'failover' : undefined
      return {
        ...decision,
        messages: [...decision.messages, switchNotice(previous, state.route, reason)],
      }
    }, { prepend: true })

    // 4) 组装变量纠正：system prompt 里的 provider/model 变量随路由走
    agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const assembled = await next()
      if (state.userOverride || state.route === undefined || assembled === undefined) return assembled
      return {
        ...assembled,
        variables: {
          ...assembled.variables,
          provider: state.route.provider,
          model: state.route.model,
        },
      }
    }, { prepend: true })
  })

  return () => {
    if (probeTimer) clearInterval(probeTimer)
  }
}
