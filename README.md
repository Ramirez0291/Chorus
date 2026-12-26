# Chorus

**我不想再多装一个全能 ADE 桌面壳，只想让手上的几家 AI 好好配合干活。**

[![Node >= 24](https://img.shields.io/badge/Node-%3E%3D24-339933)]()
[![SQLite Built-in](https://img.shields.io/badge/SQLite-node%3Asqlite%20FTS5-003B57)]()
[![Windows Tray App](https://img.shields.io/badge/Desktop-WinUI%203-0078D4)]()
[![License: AGPL-3.0-only](https://img.shields.io/badge/License-AGPL--3.0--only-blue)](LICENSE)

---

## 留在原来的窗口里工作

在 Claude Code、Codex 或 Antigravity 里提出目标，让当前 Agent 负责协调。打开桌面端的「复盘」，可以按日期和任务看分工、交接、问题与成果。在「项目协作图」里还能回看本地工具留下的项目活动。几个窗口同时在改一个项目，去「改动」里看还有哪些文件没合并，合起来会不会冲突。

第一次打开「复盘 → 项目回顾」，就能看到今天和前两个自然日留下的记录。无需先连接 MCP。Chorus 在本机读取支持的会话日志、协作记录和已知仓库的本地分支。重新打开时会补读仍然保留的历史。多个项目可以用「全部项目进展」切换，也可以按周回看最近四个七天区间。

- **项目进展**优先每天选一条提交、任务结果或讨论，按时间顺序排列。每个仓库每个区间最多读取 200 次本地分支提交，包含其他人提交的工作。提交单独展示，不根据 Git 作者猜测 Agent。
- **参与者与贡献**按客户端和可识别的子代理角色汇总，展示代表性摘录和文件。两位 Agent 编辑同一个文件会各自保留记录，项目文件数按规范化路径去重。客户端上报的文件会标明来源。没有成功回执的工具请求不作为已确认编辑。
- **决定与讨论**从项目匹配的有效工作记忆中选取用户说过或确认的决定，另列审批和包含理由的原话。建议是否采纳要看后续记录。这里不读取私人记忆，也不会把推断写回记忆库。

点击有箭头的记录可核对本机原文，点击日期可查看每日摘录。原文长度受客户端日志和提取器限制。回顾在本机按规则整理，不调用模型。记录数不代表工时或质量。

Chorus 通过会话和近期任务识别仓库，在本地索引中保留近期发现的仓库路径 30 天，补查最近的 32 个仓库。也可用环境变量 `CHORUS_REPOS` 补充没有 Agent 日志的本机 Git 仓库绝对路径，Windows 下用分号分隔。只有 Git 记录时，Chorus 无法还原对话和修改理由。

在默认数据目录中，点击「连接 Agent → 自动配置 MCP」选择常用客户端。确认后调用本机可执行的 Claude Code、Codex 或 Antigravity CLI 注册当前用户的本地服务。没有找到 CLI、已经有同名服务、使用自定义数据目录或 Claude 桌面端时，可通过「人格 → MCP 接入」查看手动配置。单独运行 `node dist/cli/index.js setup` 只打印指引和登记状态。接收分工的本地 CLI 需要已安装并登录。换窗口接续时，请使用同一 Chorus 数据目录。

新开对话，试着说「请用 Chorus 列出最近的协作计划，不启动任务」。空列表也是有效结果。已注册的主窗口可以从 MCP 服务说明读取协作方式。使用托管指令的用户可再同步一次。

| 在原窗口里说 | 主 Agent 的操作 |
|---|---|
| 请 Claude 只读复核这个方案，指出最容易失败的一步。 | 建一个任务，调用一次只读执行 |
| 按定下的接口，让 Codex 实现后端，Claude 实现前端，允许各自在独立分支修改。先让我看两边的检查结果。 | 建两个无依赖步骤，分别设置写入权限和检查命令，并行启动，保留两个分支 |
| 让守塔人和领航员分别推演灯塔熄灭后的行动。两人都回答后，由记录员整理冲突，保留分歧。 | 两个角色独立执行，都答完了记录员自己开工，接收双方结论 |
| 昨天灯塔那组角色讨论到哪里了？ | 查询计划和各步结果，列出仍需决定的事项 |

### 在 ChatGPT Work 和 Claude Cowork 里工作

在常用客户端发起工作。Chorus 窗口用来回看会话、检查改动、处理审批和继续已有任务。没有本机会话日志时，Chorus 无法自动读取聊天记录。可在已连接 Chorus 的客户端说「用 Chorus 记录这次项目进展和本轮改过的文件，不要创建任务」。客户端调用 `chorus_activity`，提供 `client`（`work` 或 `cowork`）、`project`（宿主机项目的绝对路径）、`summary`（最多 240 字）和可选的 `files`（本次实际改过的项目内路径）。同一对话后续沿用第一次返回的 `session`。

能运行本地命令的客户端也可以在项目目录执行：

```sh
chorus activity work --summary "简化工作台标题栏" --ref desktop/Chorus.Desktop/MainWindow.xaml
chorus activity cowork --summary "复核窄屏布局" --session review-01
```

Work 默认使用当前环境提供的 `CODEX_THREAD_ID`。没有会话编号时会生成并返回一个。上报和桌面应用须使用同一个 Chorus 数据目录。摘要和路径会保存在本机数据库，显示在工作台、协作图和项目回顾里，协作图导出也包含上报记录。请勿传入聊天原文、文件内容或密钥。上报不会产生派遣或 Token 统计。

即使客户端没有上报，它在这台电脑上改过的文件也会出现在下面说的「改动」里，只是写不出是谁改的。

### 几个窗口同时改，在一处看全

同一个项目常常是主目录里开着两个窗口，旁边还有工作树和云端分支。桌面端打开项目，点「改动」，没合进主干的文件都在一张表里。每行一个文件，每列一处在改的地方，格子里写着加减了几行、是哪个窗口改的。同一个文件有两处在改，Chorus 会先试着合一遍，最右边写着会不会冲突。

不开桌面端，在哪个终端里敲都一样：

```powershell
node dist/cli/index.js changes             # 看当前项目；看别的项目加 --project <目录>
node dist/cli/index.js changes --watch     # 停在这儿，每 10 秒看一次
node dist/cli/index.js changes --fetch     # 先拉取一次远端再看
```

- **只看，不动手。** 试合并在临时目录里做，用完就删。工作区、暂存区和分支都不碰，仓库里的钩子也不会触发。
- **平时不联网。** 远端分支停在上次拉取时的样子，表上写着那是多久以前。要看最新的，点「拉取远端」或者加 `--fetch`。
- **是谁改的，看本机的会话记录。** 用命令或脚本改的文件没留下编辑记录，写「来源不明」，不去猜。云端和别的电脑上的改动，推到远端、拉取下来以后才看得到，写的是提交上的署名。
- **两个窗口在同一个目录里改了同一个文件，分不出哪几行是谁写的。** 磁盘上只有一份，这里只能告诉你两边都动过。想分得开，就给它们各开一个工作树。

超过 14 天没动的分支不单列，表格下面会写一句。天数可以改，命令里用 `--days`。

### 主 Agent 如何接力

单次求助使用 `chorus_task_create` 和 `chorus_dispatch`。多步骤协作时，调用 `chorus_workflow_plan` 保存计划。示例参数如下。

```json
{
  "workflow_id": "lighthouse-01",
  "title": "灯塔熄灭之后",
  "goal": "暴雨中灯塔熄灭。推演接下来的五分钟。",
  "steps": [
    {"id":"keeper","vendor":"claude","role":"守塔人","goal":"说明你的行动与理由"},
    {"id":"pilot","vendor":"agy","role":"领航员","goal":"从船上判断局势并行动"},
    {"id":"scribe","vendor":"codex","role":"记录员","goal":"按时间整理双方行动，标出冲突","after":["keeper","pilot"]}
  ]
}
```

1. 主 Agent 调用 `chorus_workflow_run`，传入 `{"workflow_id":"lighthouse-01","steps":["keeper","pilot"]}`。默认只读。重复请求复用已有执行。
2. 两个人都答完，记录员自己开工。后答完的那一步收尾时会看一眼计划，前置都做完的只读步骤当场启动。没有常驻进程，主窗口关了也照样往下走。
3. 调用 `chorus_workflow_status`，传入 `{"workflow_id":"lighthouse-01"}` 看进展，换一个主窗口也能查。省略编号可找回最近 50 份计划。追问、审批、结果待核对或失败时先处理对应任务。

有两种步骤不会自己启动，要主窗口得到你的授权，再调一次 `chorus_workflow_run`：修改代码的（`mode: "write"`），和逐字交接原文的（`handoff: "full"`）。每份计划还有派遣上限，默认 12 次，你亲手启动的也算在内。到了上限，自动接力就停下来通知主窗口，剩下的由你决定。开关和上限在「设置」里，叫「自动接力」和「每份计划的派遣上限」。某一份计划想收得更紧，写上 `max_dispatches`。

每份计划最多 12 步，编号使用英文字母、数字、下划线和短横线。前置步骤须先定义。修改代码需要计划指定 `repo_path`、步骤指定 `mode: "write"`，且主 Agent 在用户授权后显式传入 `allow_write: true`。各分支不会自动合并，下游也不会自动获得合并后的文件树。失败后如需重试，核对原因并使用原任务编号重新执行，必要时重新提供上游结论。

### 派出去以后，谁来叫你

Claude Code 的窗口可以装一个门铃：

```powershell
node dist/cli/index.js hook claude             # 先看看要改什么，加 --dry-run；不要了，加 --remove
```

它往 Claude Code 的 `settings.json` 里加一条 Stop 钩子，动手前先备份，别的钩子不碰。以后窗口每说完一轮，后台就有一个等待进程盯着这个窗口派出去的活。活干完了、有追问、在等审批、失败了，或者轮到写入步骤，它会把空闲的窗口叫醒。中间某一步做完、后面还在自己跑的，不来打扰。门铃只敲门，通知由窗口自己去取，敲了没人应也不会丢。要是你让 Claude Code 每个工具都先问你，记得在 `/permissions` 里放行 `mcp__chorus__chorus_notifications` 和 `mcp__chorus__chorus_workflow_status`，不然人不在的时候，它醒了也会停在弹窗上。

Codex 和 Antigravity 的窗口没有这种钩子。派活的时候，Chorus 会把 `chorus wait <计划或任务>` 这条命令一起交给它，在 shell 里跑着，有动静就返回，默认最多等 10 分钟。看进展、取通知的工具都如实标注过，Codex 不会为它们弹窗；派活照旧要你点头。

通知认窗口：A 窗口派的活，B 窗口只看得到还有几条没取，拿不走。原来的窗口关了，同一家客户端在同一个项目里新开的窗口会接手。

桌面应用开着的话，「需要你」里还有停工提醒：计划开了工、没做完，也没有谁在跑，3 分钟没动静说一次，之后每 10 分钟一次，最多 3 次。

### 让 worker 互相问

worker 拿不准的事，可以在回报里写给同事。收件人填步骤编号，不在计划里的任务填 `codex`、`claude` 或 `agy`。比如做界面的 `ui` 想知道价格是不是整数分，写给 `api`，`api` 就续着自己原来的会话醒来回答，答案送回去，`ui` 接着干。你也可以点名：主窗口用 `chorus_board_post` 的 `to`，终端里在 `chorus post` 后面加 `--to api`。

这样被叫醒的一律只读，次数也算进派遣上限。写入步骤等到了回复，不会自己接着改代码，要由主窗口用 `mode: "write"` 再派一次。

### 决定把哪些内容交给下一位

默认只传直接前置步骤的摘要、进展和产物引用。如果记录员需要逐字核对两方说法，给记录员步骤增加 `"handoff":"full"`，并在用户同意后调用 `chorus_workflow_run` 时传 `"allow_context":true`。Chorus 校验每份最终答复的长度和哈希，不会把诊断日志一起交接。旧记录没有校验信息、原文变化或资料太长时会停止交接。

主窗口也能用同一个调用的 `context` 字段向单个指定步骤提供用户同意共享的可见对话。正文会进入本地运行参数文件并发送给该步骤的目标客户端。不要提供凭据、私人记忆或不相关的会话。此功能不会自动复制其他窗口的完整历史、内部推理或隐藏指令。

## 为什么会攒出这个东西？

重度写代码的开发者，现在手上大概率都不止一个 AI 订阅。

我自己的日常就很典型：主力待在 Claude Code 里干活，碰上棘手的并发逻辑或者想换个脑子审代码，顺手派给 Codex；查长资料、做梳理的时候切去 Antigravity 或 Claude 桌面端。说实话，Claude 待在 Claude Code 里、Codex 待在 Codex 里，各自顺着官方后训练出来的原生 Harness 跑，单点战斗力才最满——我并不想为了“统一”，把所有工具全塞进一个吃掉好几个 G 内存的 Electron 大壳子里。

真正让人每天挠头的，从来不是缺个新外壳，而是三件很实在的事：

1. **记忆碎了一地**：昨天在 Claude Code 里拍板的架构决策和踩过的坑，今天切到 Codex 又得从头讲一遍。
2. **人格各管各的，还怕被乱改**：想让 Claude 当严谨架构师、Codex 当写代码/审代码的狠人、Antigravity 当调研员，总不能手工维护好几份 `CLAUDE.md` / `AGENTS.md` / `GEMINI.md`；更不想哪天被某个工具悄悄往记忆前面加一句“随便看看的参考笔记，不算指令”，把我定下的铁律直接降权无视——这谁顶得住？
3. **跨厂派活没有护栏**：手工复制粘贴上下文会漏掉硬约束，并发改代码容易写串分支，最吓人的是超时重派之后，老进程半小时后“诈尸”跑完回报，静默把新成果覆盖掉。

所以 Chorus 的定位很克制：**把主窗口的自由还给你，底下的 Worker 全部保留各家原生 CLI 和你自己的订阅**，它自己只当一层极薄的本地核心：

- **集中本地记忆**（把之前单独写的 `mem0sys` 完整融了进来）：一次记下，全端共享，不锁死在任何一家云端。
- **分 Agent 人格与规则**：给每家配好人设，安全同步到各自的指令文件，不碰你手写的其他内容。
- **跨厂商任务接力**：硬约束必达、独立 `git worktree`、`dispatch_id` 防诈尸围栏、确定性门禁验收、原生会话增量续接。
- **一个常驻托盘的小窗口（Windows）**：用来看状态、管记忆、切人格、盯用量。

> **说好不造桌面壳，怎么又多了个桌面应用？**  
> 因为它根本不是 ADE。之前试过本地网页面板，但每次想看一眼状态还得先开终端敲命令起服务，实在太难用，索性归档了。现在这个 WinUI 3 小窗口平时缩在系统托盘里，**不开任何网络端口**，纯靠父子进程 stdio 管道通信——不托管终端、不替你写代码、也不越权代批，纯粹是个顺手好用的本地控制台。

---

## 核心设计：不搞玄学，只补真痛点

### 1. 跨厂商接力：四块“防翻车”补丁

把活派给另一家 Agent 时，最怕的不是模型不够聪明，而是协作失调、漏约束和脏写：

- **有界布告板 + 硬约束必达**：布告板只收 4 类条目（`contract` / `milestone` / `question` / `artifact_ref`），单条最多 1500 字，搜索最多回 5 条、查看最多 10 条——所有试错日志和报错堆栈全锁在临时目录里，别往布告板倒垃圾。你定下的硬约束（`contract`）走必达队列，进交接包时**永不裁剪**。
- **`dispatch_id` 围栏 + 独立 `git worktree`**：每次派活都有全局单调递增的 `dispatch_id`。重派或放弃之后，哪怕旧进程半小时后诈尸回报，系统直接甩一个 `stale_dispatch` 记进审计日志；连续失败 3 次自动熔断；状态不明（`unknown`）绝不无脑重试，老老实实等人工对账。涉及写代码的派遣一律开独立 `git worktree`（分支 `chorus/<task>/d<n>`），最终合并权永远握在人手里。
- **双层会话游标**：在本地 SQLite 里记下每家模型的原生 session ID 和已经同步到的布告板位置。同一个任务再找同一家时，尽量续上原生会话、只推漏掉的那段增量；续不上就老实丢游标重开并写明，不混着糊弄人。
- **硬范式下沉成门禁，别光靠“向提示词祈祷”**：任务上直接挂确定性门禁（`gates`，比如单测、typecheck、lint），退出码非 0 直接打回，上下文再长也不会“忘了”。

补丁只管不翻车，不管往前走。早先 Worker 干完只留一条通知，主窗口不来问，下一步就不动，说是接力，棒子得靠人一趟一趟递。后来看到 [Alma](https://github.com/yetone/alma) 的做法，活干完就去叫醒该接手的人，才补上缺的这一圈：就绪的只读步骤自己启动，布告板条目能写给指定的 Worker，主窗口有了门铃。写代码、批审批、合分支，照旧等人。

### 2. 集中本地记忆：人看得懂，密钥写不进去

默认存在 `~/.chorus/memory/`（可用 `CHORUS_HOME` / `--home` 改根目录，或用 `CHORUS_MEMORY_HOME` 单独指定记忆目录）：

- **纯 Markdown 是唯一真相源**：一条记忆就是一个带 YAML frontmatter 的 `.md` 文件，随时能直接打开编辑或用 git 备份。`.index/search.db` 只是 SQLite FTS5 索引缓存，删了随时重建。
- **治好中日文搜不到双字词的毛病**：自建 `unicode61` + 2-gram/1-gram CJK 预切分，像「窄屏」「采购」「楽天」这种 SQLite 默认 trigram 搜不到的词都能稳稳命中。换个说法也有办法：记的时候把别的叫法写进标签，搜的时候用 `|` 隔开几种说法，比如 `手机端 金额 | 窄屏 价格`。
- **`work` / `private` 双分区**：私人区的东西严格锁在本机，绝不会混进代码派遣的交接包里。
- **确定性信任分**：`本人确认 (100)` > `本人口述 (85)` > `Agent 推断 (65)` > `外部导入 (55)` > `外部内容 (35)`，加上跨会话确认加分、新鲜度微调和争议降权，谁该排前面算得明明白白。同一句话换个会话又记了一遍，不会多出一条，给旧的那条加一次确认；同一个会话里念叨几遍只算一次。
- **交接包宁缺毋滥**：派活时先看记忆是不是这个项目的，再看说的是不是一回事，最多带 5 条，够不上就一条不带。硬约束不走这条路，照旧全带。
- **每天整理一次**：当天第一个用到记忆的窗口，或者开着的桌面应用，会顺手整理一遍。一字不差的合并掉，多出来的只标失效、不删除。说法相反的、可能重复的列出来，等你在终端里跑 `chorus memory tidy`，或者在桌面端「记忆 → 整理建议」里一对一对定。拿不准的可以先请一家模型看看（`--ask codex`，也能在设置里选好哪家每天看一次，默认不问），它只能留下看法。你确认过的条目，只有你能改：要在你自己打开的终端或者桌面应用里动手，Agent 在它的 shell 里敲同样的命令会被挡回去。
- **12 条密钥正则硬拦截（Secret Guard）**：写记忆、改人格、存规则前全部过一遍扫描，私钥、OpenAI/Anthropic Key、GitHub Token、AWS Key、JWT、数据库连接串、中英文密码赋值，命中直接拒写，绝不落盘。
- **软记忆与硬约束彻底劈开**：2000 字以内的浅层快照（`shallow.md`）零模型依赖即时重算，只收 `work` 区有效且非 `external` 的条目，强制包在 `<chorus-memory>` 数据边界里当“历史事实参考”，绝不和你的硬约束混在一起互相打架。后来记的说了「不再用 Vercel」，旧的那条就不进快照；分不清该听哪条的，两条都留着，提醒 Agent 先问你。

### 3. 分 Agent 人格与安全同步

- 人格文件放在 `memory/personas/*.md`，独立于记忆评分，而且 **MCP 不暴露任何修改人格的工具**——模型改不了自己人设。
- 内置 5 套能直接上手的模板：`default`（通用务实）、`architect`（严谨架构师）、`coder`（专注实现工程师）、`reviewer`（苛刻代码审查官）、`researcher`（深度调研分析员），随便改、复制或自己写。
- 运行 `chorus sync` 时，只更新 `~/.claude/CLAUDE.md`、`~/.codex/AGENTS.md`、`~/.gemini/GEMINI.md` 里的 `<!-- BEGIN chorus-memory --> ... <!-- END chorus-memory -->` 托管区块，区块外你自己写的内容、BOM、换行符原样保留；首次写入或用 `--remove-legacy` 清理旧块前会自动备份到 `memory/backups/`。
- Claude 桌面端也顺手照顾到了，内置可一键复制的 `claude_desktop_config.json` 和首轮 `memory_bootstrap` 引导词。

### 4. 两条死守的底线

写这套东西的时候就给自己划了两条绝不松口的红线：

1. **审批永远归人**：涉及 `human_permission` 的审批，Agent 经 MCP 代批一律直接拒掉，必须在你自己打开的终端里亲手敲一遍审批 ID 才算数，Agent 的 shell 就算开着伪终端也不认；**审批超时永远不会自动变成批准**。桌面端就算开着 Windows 勿扰，也会在右下角弹一张不抢焦点的小卡片提醒你，点一下拉起终端去确认。
2. **绝不偷切计费，绝不背着你放飞权限**：拉起 Worker 时不传任何 `*_API_KEY` 环境变量，你自己设过的也先去掉。不然 `claude -p` 和 `codex exec` 就算登录着订阅，见到 key 也会改用它，悄悄按量计费。真想按量计费，在那家 CLI 里用 key 登录一次就行（`codex login --with-api-key`、`claude auth login --console`）。也绝不往命令行里塞 `--yolo`、`--dangerously-skip-permissions`、`danger-full-access` 这类参数。

---

## 3 分钟跑起来

### 环境要求

- **Node.js ≥ 24.0.0**（直接用内置 `node:sqlite`，零 C++ 原生编译依赖，省心）
- **Git**（写任务开独立 worktree 用）
- 至少装好并登录一家原生 CLI：`claude`（Claude Code）、`codex` 或 `agy`（Antigravity）
- （可选，仅编译 Windows 桌面小窗口需要）**.NET 9 SDK**

### 1. 拉代码编译

```powershell
npm install
npm run build
```

### 2. 先体检，再初始化

```powershell
# 扫一遍本机 Node、Git、三家 CLI、记忆库和同步状态
node dist/cli/index.js doctor

# 初始化 ~/.chorus 与记忆库，顺手把各家的一键 MCP 配置打出来
node dist/cli/index.js setup
```

只需要在各家客户端挂一次统一 MCP（`chorus mcp --agent <claude|codex|agy|claude-desktop>`），协作工具（`chorus_*`）和记忆工具（`memory_*`）就全打通了。

### 3. 给各家分配人格并同步

```powershell
# 从内置模板建几套常用人格
node dist/cli/index.js persona create architect --preset architect
node dist/cli/index.js persona create coder --preset coder
node dist/cli/index.js persona create researcher --preset researcher

# 按习惯分派给不同 Agent
node dist/cli/index.js persona set claude architect
node dist/cli/index.js persona set codex coder
node dist/cli/index.js persona set agy researcher

# 安全同步进各家指令文件（以前用过旧版 mem0sys 或 v0 的话，加 --remove-legacy 先备份再清旧块）
node dist/cli/index.js sync --remove-legacy
```

如果之前攒过 `~/.mem0sys` 或旧版 v0 记忆库，可以单向导进来，原目录一个字节不碰：

```powershell
node dist/cli/index.js memory import --from "$env:USERPROFILE\.mem0sys" --dry-run
node dist/cli/index.js memory import --from "$env:USERPROFILE\.mem0sys"
```

### 4. 启动托盘桌面小窗口（Windows 推荐）

```powershell
npm run desktop
```

编完直接双击 `desktop\publish\Chorus.exe`。想先拿假数据逛一圈看看长什么样，也可以跑一下演示库：

```powershell
npx tsx tests/panel/seed-cli.ts .chorus-dev/demo-home
.\desktop\publish\Chorus.exe --home .chorus-dev\demo-home
```

在「设置」里能一键加到开始菜单和开机自启（开机静默缩进托盘，不弹脸）。

---

## 常用命令速查

平时在主窗口里走 MCP 最省事，想在终端里直接敲，常用的也就这几条：

```powershell
# 体检与接入
node dist/cli/index.js doctor
node dist/cli/index.js setup --agent claude --sync

# 记一条、搜一条、看今天的记忆
node dist/cli/index.js memory write --summary "金额一律用整数分" --type decision --zone work --project shop
node dist/cli/index.js memory search "整数分"
node dist/cli/index.js memory search "手机端 金额 | 窄屏 价格"
node dist/cli/index.js memory list --today
node dist/cli/index.js memory stats

# 整理记忆：说法相反、可能重复的，一对一对问你留哪条
node dist/cli/index.js memory tidy

# 看人格与同步预演
node dist/cli/index.js persona presets
node dist/cli/index.js persona list
node dist/cli/index.js sync --dry-run

# 走一趟完整的跨厂派单
node dist/cli/index.js task create --title "窄屏价格" --goal "修好窄屏下价格被挤没" --repo D:\shop --gate "npm test" --coordinator claude
node dist/cli/index.js post t_xxxxxxxx --kind contract --body "窄屏下价格和购买按钮必须同时可见"
node dist/cli/index.js dispatch t_xxxxxxxx --tier balanced --mode write
node dist/cli/index.js task brief t_xxxxxxxx

# 装门铃；看计划走到哪了，启动写入步骤，在终端里等动静
node dist/cli/index.js hook claude
node dist/cli/index.js workflow status lighthouse-01
node dist/cli/index.js workflow run shop-01 ui --allow-write
node dist/cli/index.js wait shop-01 --timeout 30m
```

---

## 短板摆在明面上（以及什么时候别用它）

光夸自己没意思，现在版本还不够完美的地方直接摊开说：

- **三家适配器目前还是“一次性 CLI”**：现在走的是 `codex exec` / `agy -p` / `claude -p`，能观察（Codex）、能中断、能续会话，但**还不能半路暂停追问或中途弹审批**，Worker 只能在跑完这一轮后的回报里提出 `question` 或 `needs_approval`。升级到 `codex app-server`、`agy acp`、Claude Agent SDK 双向通道是下一步的事。问同事也一样，跑完这一轮，话才送得出去。
- **门铃只有 Claude Code 有**：Codex 和 Antigravity 的窗口得自己跑着 `chorus wait`，等的时候窗口占着。Claude Code 那边也不能一直叫，你不说话的时候，最多连着叫醒 8 次。脚本里的 `claude -p` 装了门铃之后，会等派出去的活有了结果才退出。
- **矛盾和重复靠规则认，认不全**：「不再用 Vercel」「改成 Cloudflare」这种写明白的，认得出来。拐着弯说的会漏，运气好会列进“可能重复”。用词完全不一样的两条，说的是同一件事也看不出来，这里没接向量检索。
- **「只有你能动」防的是顺手代劳，防不住存心绕**：记忆是普通的 Markdown，状态在 SQLite 里，一个能在你账号下随便跑命令的 Agent 真要绕，直接改文件就行。这一层得靠各家客户端自己的沙箱和权限弹窗。
- **worktree 故意不自动合也不自动删**：每次写派遣的成果落在 `chorus/<task>/d<n>` 分支，目录在 `~/.chorus/worktrees/`。验收完自己 `git merge`，麻烦一点，但心里踏实。
- **桌面应用目前只有 Windows 版（WinUI 3）**：底层 CLI、MCP、数据层和 `chorus bridge` 都是跨平台的，macOS / Linux 想套小窗口的话得另写壳。另外托盘图标第一次可能会躲进任务栏的 `^` 折叠区，手动拖出来就行；如果 Node 是只在某个终端里临时加进 PATH 的，在设置里手填一下路径。
- **别盲从架构洁癖**：
  - 如果你只是**偶尔跨模型问一句**，开两个原生窗口手动复制粘贴，零维护成本，最香，真没必要上 Chorus。
  - 如果你天天同时盯 4、5 个 worktree、重度靠内置浏览器点元素调前端，直接上 Orca 这类重型工位更顺手。
  - 如果你跟我一样——**主窗口随任务随便换、想把所有模型拴在同一套本地记忆和规矩上、关掉一个窗口换另一家工具时依然清清楚楚知道“谁在干什么、哪些决定还算数、哪份改动可以放心合进主分支”**——那 Chorus 就是冲着这件事写的。

---

## 开发

开发与测试：

```powershell
npm run typecheck    # TypeScript 严格类型检查
npm test             # 跑全部单元、验收盲测、适配器、面板与记忆/人格测试
npm run build        # 编译 dist/
npm run desktop      # 编译并发布 desktop/publish/Chorus.exe
```

许可：[AGPL-3.0-only](LICENSE)。
