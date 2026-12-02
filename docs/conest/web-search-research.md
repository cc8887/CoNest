# CoNest 的 Agent 怎样做网络调研

2026-12-02 在开放网页工具前核对 CoNest 和 DSH `0.2.3-alpha.3` 发布包。下文记录接入前的调查。当前源码已为个人工单默认放行原生 `web_search` 和 `web_fetch`，部署所需凭据见[微信 Runtime 说明](weixin-runtime.md)。[容器锁文件](../../containers/dsh/package-lock.json) · [DSH 同版本工具说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/web/tool-web/README.md)

## 工具在哪里

| 能力 | DSH 和供应商提供的行为 |
| --- | --- |
| 搜索 | `web_search` 接收 `queries`，通过 `ctx.web.search()` 返回带 URL 的来源，以及供应商提供的标题、摘要等。DSH 自带 `deepseek-search-api`，直接调用 Search API。另一选项 `deepseek-official` 用一次额外的 DeepSeek 模型请求完成搜索。[工具契约](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/web/tool-web/README.md) · [Search API 适配器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/web/web-deepseek-api/README.md) · [模型搜索适配器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/web/web-search-deepseek/README.md) |
| 读原文 | `web_fetch` 接收单个 URL。本地 `http` 后端从运行 CoNest 的机器请求页面，能访问回环和私网地址。选择 `deepseek-fetch-api` 时，DSH 把 URL 发给 DeepSeek，由其抓取并返回 Markdown。[HTTP 后端](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/web/web-fetch-http/README.md) · [DeepSeek Search & Fetch](https://api-docs.deepseek.com/guides/search/) |

DSH 的基础配置已挂载服务与这些后端。按默认搜索路由，hy4 所用的 `conest` 属于非 DeepSeek 路由，会优先选择 `deepseek-search-api`。默认取页选本机 `http`。官方搜索与云端取页需要 DSH 能解析的 DeepSeek 凭据，例如独立配置的 DeepSeek API key。该 provider 会检查凭据是否存在。如果缺失，即使安装了包，工具也可能不出现在模型请求里。CoNest 的 `CONEST_TEST_API_KEY` 配给腾讯模型端点。[基础配置](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/bundle/base/cordis.patch.yml) · [凭据解析与就绪检查](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/web/web-deepseek-api/README.md) · [CoNest 模型配置](../../examples/weixin.profile.cordis.patch.yml)

## 接入前成员工单为什么搜不了

普通 worker 的 preset 已挂 `dsh-tool-web` 并显式设了 `fetch: false`，微信示例又把普通 worker 的插件列表置空。更直接的原因是，个人租户的路由器和 worker 都使用专用的 `dsh-superagent-member` preset，里面只有时间上下文和历史压缩。成员模式下，会话工具限制将继承工具清空，宿主 `Members.tools()` 还会拒绝工单工具许可集之外的名称。在 DSH 高级控制台选好搜索后端，只能解决供应商配置这一层。[角色 preset](../../cordis.patch.yml) · [微信配置](../../examples/weixin.profile.cordis.patch.yml) · [会话工具限制](../../src/app/sessions.ts) · [成员工具权限](../../src/app/members.ts)

## 建议先接通一张个人调研工单

1. 在已授权的个人工单 worker 中开放这两个原生能力，前台路由器只负责识别意图和建单。宿主在调用前及异步结果返回时检查成员仍启用、工单归属和工单状态，把报告存回该成员的原工单。调用预算以工单计，限制查询数、取页数和等待时间。[会话绑定与工具执行](../../src/app/sessions.ts) · [租户归属与撤权](../../src/app/members.ts)
2. 优先显式选 `searchProvider: deepseek-search-api` 和 `fetchProvider: deepseek-fetch-api`。首版即可从搜索结果打开一手来源，也能避免把 N100 的内网读取能力交给租户。搜索适配器默认把当前 Session 最近的人类输入截取 128 个字符，作为 `ori_question` 额外发送。建议设 `sendOriginalQuestion: false`，让提供方只收到本次检索所需的查询词，取页时只收到目标 URL。官方直调 Search 与 Fetch 截至核对日各按每 1,000 次成功请求 0.75 美元计费。[适配器配置](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/web/web-deepseek-api/README.md) · [官方计费](https://api-docs.deepseek.com/guides/search/)
3. 从个人空间提交一个涉及近期事实的问题，核对实际模型工具声明、搜索结果、原文读取、报告中的可打开来源，以及该报告的租户可见范围。离线可以用固定查询和带唯一事实的模拟页面检验报告确实读过原文，并覆盖缺凭据、工具失败和处理中撤权。再用真实 hy4 和已配置的搜索服务完成一次端到端冒烟。[现有个人工单离线入口](../../tests/offline-personal.spec.ts) · [项目回归约定](../../AGENTS.md)

如倾向于其他搜索服务，社区插件 `dsh-web-search-plugin@0.8.1-alpha.1` 的依赖声明覆盖当前 DSH，可以沿用同一个 `web_search` 接 Tavily、Brave 或自托管 SearXNG。作者列出的隔离验证版本是 `0.2.2-rc.5` 和 `0.2.3-alpha.2`，供应商响应使用 mock。npm 的 `latest` 指向 `0.8.0`，其 peer 依赖未覆盖当前预发布版。采用前还需在 CoNest 中验证候选版本。[候选版包清单](https://registry.npmjs.org/dsh-web-search-plugin/0.8.1-alpha.1) · [0.8.0 包清单](https://registry.npmjs.org/dsh-web-search-plugin/0.8.0) · [插件文档与验证范围](https://github.com/X-C1811/dsh-web-search-plugin/blob/64bc963329b3212ccc4e3613b9e2326beb84440b/README.md#requirements)

另用容器入口生成无凭据临时 profile，再用 DSH CLI 运行 `--profile conest --dump-config`，退出码为 0。合成配置挂有 `web-deepseek-api`，取页选 `http`，根级 `tool-web` 禁用并由各 preset 提供工具。成员 preset 仅含时间与压缩，普通 worker 和路由器的插件列表均为空。真实搜索账户、hy4 工单调研链路及 N100 的网络可达性仍待运行验收。[容器入口](../../containers/entrypoint.mjs) · [DSH Web 应用配置](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/bundle/web-app/cordis.patch.yml)
