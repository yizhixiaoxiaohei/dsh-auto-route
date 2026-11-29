# dsh-auto-route

零 token 启发式**自动模型路由**插件：简单任务自动切弱模型省 token，复杂任务自动升强模型保质量。

## 怎么工作

| 环节 | 机制 |
| --- | --- |
| 分类时机 | 每条真人用户消息入队时（`agent/inbox/inserted`，先于 prompt 组装），零 token 启发式打分 |
| 路由生效 | `agent/request` 监听器以 `{prepend:true}` 插到队头，对请求配置做最终覆盖（本机 0.2.1-rc.x 专属机制，与 GitHub master 的 `agent.model.select()` 不同） |
| 切换提示 | 模型变化时自动追加上官方同款 `[model changed: ...]` 会话通知 |
| 用户优先 | 用户在界面手动选模型 → 插件立即让路，本会话永久停止自动路由 |
| 只分类真人输入 | 工具结果、合成注入、子 agent 委托（`source.kind !== 'user'`）不参与分类 |

## 默认配置

```yaml
- id: dsh-auto-route
  name: dsh-auto-route
  config:
    enabled: true
    threshold: 1        # 得分 >= threshold → strong，否则 weak
    weakProvider: deepseek-account
    weakModel: deepseek-flash
    weakEffort: low     # 省 token：弱模型用低推理档
    strongProvider: deepseek-account
    strongModel: deepseek-v4-pro
    strongEffort: ~     # undefined = 用适配器默认
```

## 打分规则（零 token，刻意保守）

- **+分（偏强模型）**：长消息（>400 字符 +3，>800 +4）、代码块、报错/排查/修复关键词、复杂任务动词（重构/设计/实现/分析/优化…）、多任务编号（1. 2. 3.）、图片/文件附件
- **-分（偏弱模型）**：短消息（<40 字符）、寒暄、简单翻译、短百科问答、纯标点
- 宁可在长/难任务上误升强模型，也不在简单任务上误升——省 token 的前提是不翻车

## 安装

1. `package.json` 的 dependencies 加 `"dsh-auto-route": "link:<本目录绝对路径>"`，`dsh.profile.bundles` 追加 `"dsh-auto-route"`
2. `cordis.patch.yml` 追加上述配置条目（想用默认值可只写 `id` + `name`）
3. 重启 DSH

## 已知边界

- 首次请求（会话尚无 request header）不追加切换通知（与官方行为一致）
- 模型切换从「下一条用户消息」生效；进行中的 turn 内不打断
- 子 agent 不路由（默认跟随各自会话配置），避免干扰并行子任务
