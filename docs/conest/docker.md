# CoNest Docker 验证版

`v0.2.0-alpha.2` 面向 N100 的 `linux/amd64`，提供每位成员独立租户的网页注册、微信扫码绑定、个人任务页面、共享工单队列和可在工单执行期间继续对话的微信前台。前台默认使用 `hy4-flash`，后台共享一个 `hy4` worker。镜像包含 Node 24.22.3、固定 DSH 0.2.1-alpha.2 和已构建的 CoNest；宿主无需安装 Node 或 pnpm。它是预发布版，N100 真机与多个真实微信账号仍待现场验收。旧 `v0.1.0-m0.1` 只支持一位 owner。

## 从指定提交打包

给包含有效 `Docker package` 工作流的目标提交打标签，再推送该标签。标签使用 `docker-v主版本.次版本.补丁版本`，三个版本段均由数字组成。可以加预发布后缀，例如 `docker-v0.2.0-alpha.4`。后缀以连字符分隔，首字符须为 ASCII 字母或数字，其余字符可以是 ASCII 字母、数字、点或连字符。

```bash
git tag -a docker-v0.2.0-alpha.5 <commit-sha> -m "Build CoNest Docker package"
git push origin refs/tags/docker-v0.2.0-alpha.5
```

在 GitHub 的 **Actions → Docker package** 中打开对应运行，从 **Artifacts** 下载镜像归档和 `SHA256SUMS`。工作流在上传前执行 Linux 镜像冒烟和重启检查。正式预发布仍由 `v*` 标签触发，附件可在 Releases 里下载。

`on.push.tags` 使用 GitHub Actions 的 glob 语法。当前过滤器匹配数字版本和以字母或数字开头的后缀，完整后缀由 Bash 正则校验。早期把 `[a-zA-Z0-9.-]+` 写入 glob，末尾的连字符被当作字符范围的起点，导致 GitHub 在分配 runner 前拒绝工作流。修改过滤器后可先运行 `actionlint .github/workflows/docker-package.yml`。如果已推送的标签指向配置有误的提交，请为修正后的提交创建并推送新标签。

## 下载与启动

从同一 GitHub Release 下载所有附件到独立目录，包括镜像归档、源码、Compose、模型模板、DOCKER.md、VALIDATION.json 和 SHA256SUMS。

```bash
sha256sum --check SHA256SUMS
docker load --input conest-0.2.0-alpha.2-linux-amd64.docker.tar.gz
mkdir -p secrets
cp model-test.env.example secrets/model-test.env
chmod 700 secrets
chmod 600 secrets/model-test.env
```

在本机编辑 `secrets/model-test.env`，填写已有 Tencent API key。模型供应商为 `https://copilot.tencent.com/v2/`，协议为 `openai-completions`。从当前源码初始化的新成员模式用 `hy4-flash` 作为前台模型，`hy4` 作为后台模型。旧数据卷的设置按微信 Runtime 文档升级。镜像不带真实凭证，PIN 和 key 不要贴到聊天中。Docker 管理员能访问容器环境，部署主机须可信。

用包含网页工具改动的源码构建镜像后，可在同一私有 env 文件中加入独立的 `DEEPSEEK_API_KEY`，再重建容器使环境变量生效。个人工单执行器默认获准调用托管搜索和网页读取。缺少该凭据时，其他工单仍可执行。

DSH 管理服务要求回环监听，Compose 沿用 Linux `network_mode: host`，共享容器引擎宿主网络，不做桥接端口映射。Docker Desktop 需启用 host networking（4.34+）；Windows/WSL/Podman 到宿主的网络路径仍需现场验证。

```bash
docker compose run --rm conest m0 doctor
docker compose up -d
docker compose logs -f conest
```

首次启动自动创建空成员目录和原有 `orchestrator.sqlite`，默认禁用 GitHub/飞书，使用单 worker。无需先 `m0 login`、`init` 或导出成员凭证。日志中的管理地址含访问凭据，只交给平台管理员。需要单独排查真实模型连接时，可运行 `docker compose run --rm conest m0 model`；这会调用云模型。

## 创建成员与微信绑定

1. 管理员打开日志中的启动地址（默认 `http://127.0.0.1:3088/?token=...`），认证后直接进入 **CoNest 后台 → 成员与微信**。侧栏“高级控制台”保留 DSH 配置入口（`/index.html`），无需先经过 DSH 首页。
2. 填写成员名称，系统生成该成员的二维码和一次性个人访问链接。每位成员就是一个独立租户。
3. 对应成员用本人微信扫码并确认；需要 PIN 时直接填网页。也可先将个人链接交给成员，让其在自己的“微信连接”页完成。
4. 显示“微信已绑定”后，账号、允许名单和私有凭证已自动保存，无需改配置或重启。
5. 只将个人访问链接交给对应成员。链接一天内有效且仅能兑换一次；登录持续 30 天。登录后收藏不含 `#invite` 的个人地址。换浏览器或退出后，由管理员生成新链接；停用成员会撤销所有旧登录。

个人页面可提交任务、查看本人结果、回复追问、停止和重试；微信和网页共用同一成员身份与私有工单。账号仍只收扫码 owner 的文本私聊，不接陌生人或群。同一 bot/owner 不能改绑另一个成员。

## 手机或其他设备访问

默认个人服务为 `http://127.0.0.1:3089`，只能本机访问；默认链接不能直接在另一台手机打开。DSH 管理端继续仅在回环 `3088` 使用。

对外部署个人页面时，可用可信 HTTPS 反向代理只转发个人端口 `3089`，保留外部 Host。在数据卷 `/data/dsh/profiles/conest/cordis.patch.yml` 的 `dsh-superagent` 配置中添加 `portalOrigin: https://conest.example.com`（替换为自己的真实域名，不带路径或结尾斜线），然后重启并重新生成链接。代理不能转发 DSH 管理端口。

也可直接监听具体局域网 IP：设置 `portalHost`、`portalPort`、`portalTlsCertFile` 和 `portalTlsKeyFile`，TLS 文件使用容器内的私有数据卷或只读挂载路径。非回环监听必须启用 TLS；wildcard 监听被拒绝。证书需要被成员设备信任。该网络与证书配置仍需在 N100 现场完成。

## 数据与升级

数据保存在 `conest-data` 卷：`runtime/` 工单、网页凭据摘要、扫码状态、微信凭证和回执；`dsh/` profile 与 Session；`home/` 宿主缓存。默认个人目录不保存原始登录 token，扫码 PIN 不持久化。不要复制他人的状态来建立新租户。

已有成员模式升级前先停止旧实例并备份卷；导入新镜像后使用同一成员卷启动。旧单 owner（包括 M0.1）不能继承原共享 Session 转成成员模式，应保留旧卷，创建新的卷/Compose project，再从网页重新创建和绑定。不要让两个实例同时轮询同一账号。

```bash
docker compose down
docker compose up -d
```

`down` 保留数据；`down -v` 会删除卷，不是普通停止或升级命令。旧 `init`、`init-members` 和 M0 命令保留兼容，单 owner 路径见旧版 Release 的部署说明。

默认 Compose 使用非 root UID 1000、只读根文件系统、noexec 临时目录、2 个 CPU 和 2 GB 内存，无宿主目录或 Docker socket 挂载。成员工具受宿主检查，配置网页凭据后，个人工单可使用托管搜索和取页。底层 DSH 权限预设仍为 `danger-full-access`，不构成 OS 沙箱。2 GB 是初始配置，不是 N100 的容量保证。

## 可选的 GPT Live 语音部署

使用包含 GPT Live 的源码构建镜像。默认 `compose.yml` 可独立启动。需要现场多人语音时，叠加源码中的 [compose.voice.yml](../../compose.voice.yml)。覆盖文件将宿主机的 `./secrets/voice` 只读挂载到容器的 `/etc/conest/voice`。也可以设置 `CONEST_VOICE_DIR`，指向仓库外的私有目录。

在宿主目录的 `openai-api-key` 文件中只填写 OpenAI key。声学模型和 Linux x64 原生依赖放在同目录的 `models/`。宿主目录需存在并允许容器的 UID 1000 读取所需文件。通过文件提供的 OpenAI key 不会进入容器环境，`OPENAI_API_KEY_FILE` 保存的是路径。Tencent 的评估和工单模型继续使用现有的 `secrets/model-test.env`。

```bash
docker compose -f compose.yml -f compose.voice.yml up -d
```

为已运行的容器首次追加这项挂载时，Compose 会重新创建容器并使用原数据卷。提前挂载后，可以从后台热启停语音来源。

在后台打开**局域网设备**，为已配对设备开启**用于现场多人语音**。唤起词、音色、开关和设备绑定继续由挂载的 `conest-data` 卷持久化。只挂载文件时，现场多人语音仍由后台开关和设备绑定控制。更换密钥文件后，在线关闭并重新开启语音来源，让已连接终端读取新文件。 [语音启用步骤与模型列表](gpt-live-implementation-plan.md#在-n100-上启用)

## 本地构建与验收

```bash
docker build --platform linux/amd64 --build-arg VERSION=0.2.0-alpha.2 -t conest:0.2.0-alpha.2 .
bash scripts/docker-smoke.sh conest:0.2.0-alpha.2
```

构建执行完整 `pnpm check`。smoke 检查镜像架构、非 root、原生加载器、空目录网页注册启动、DSH 签名登录、个人界面、未授权拒绝和重启。当前源码的离线镜像测试用真实 DSH 与 mock 模型/iLink 跑 10 租户和 100 工单，检查 210 次工单回传及 worker 运行期间的 3 条前台回复。

早先 mock 中的偶发回执文字断言已定位为测试 HTTP 接收端逐块解码 UTF-8，造成中文替换字符。现已完整拼接后解码，并通过每个字节分割位置和逐字节传输回归。容器报告保存在临时数据卷后提取，避免退出后 noexec tmpfs 消失导致报告丢失。
