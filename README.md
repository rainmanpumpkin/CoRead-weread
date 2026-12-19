# CoRead — 微信读书共读搭子

在桌面 Chrome 里，一边用微信读书看书，一边在原生侧栏聊天。选一段想聊的话，点「共读」，可以附上自己的第一反应。搭子会从选段里挑一个细节，给出自己的读法。你也可以直接在侧栏接着聊。

## 开始共读

需要 **Node.js 22.9+**、**桌面 Chrome 127+**，以及一个 OpenAI 兼容接口、Google Gemini 原生接口或 Anthropic Claude 原生接口。扩展不适用于 Android 上的 Chrome 或微信读书 App。

```bash
git clone --branch candidate/0.6.2 https://github.com/rainmanpumpkin/CoRead-weread.git
cd CoRead-weread
node receiver/index.js
```

1. 打开 `chrome://extensions/`，开启「开发者模式」并「加载已解压的扩展程序」，选择本项目的 `extension/` 目录。升级或回退时，在原目录换成目标版本的扩展文件，保留「开发者模式」开启，点扩展卡片上的「重新加载」，再刷新阅读页。仅重启浏览器可能还会运行旧版扩展代码。
2. 从 Chrome 工具栏打开 CoRead 侧栏。在「连接设置 → 接收端配对」点「选择文件」，选中接收端生成的 `receiver/inbox/.auth-token`。自定义 `COREAD_DATA_DIR` 时，令牌在该目录的 `inbox/.auth-token`。如果接收端通过 `COREAD_AUTH_TOKEN` 启动，请粘贴该变量的值。令牌保存在当前 Chrome 个人资料中。
3. 打开「连接设置 → 模型 API」，选择服务商，填写 API 密钥。接口地址和模型名称可留空使用服务商默认值，也可自行填写。点击「测试连接」确认接口能返回测试文本，再点「保存」。本地无密钥接口可保持「不使用密钥」。
4. 另开终端，从项目目录运行 `cd agent`，再运行 `npm start`。第一次运行或更换接口、模型后，在「模型 API」中核对已加载的地址和模型，点「确认使用此模型」。保存期间已经开始的请求可以在原接口完成；等待中的请求会保留，直到助手重启并加载已确认的设置。
5. 打开 [微信读书网页版](https://weread.qq.com/) 并进入一本书。在正文选段，点「共读」并发送；也可以在侧栏发消息。侧栏会在已接收的选段或消息下显示等待原因；回复失败后可在该条回复旁点「重试」。如果发送结果未确认，原内容会留在输入框供你确认或重发。

已有 `agent/.env` 的安装可继续使用该文件启动。首次升级时，CoRead 无法确认旧助手实际用过的接口和模型，因此先保留队列，等你核对并确认。若要保留 0.6.1 的预设，Hy4 可显式设置 `COREAD_API_BASE=https://api.hunyuan.cloud.tencent.com/v1`，MiniMax 可设置 `COREAD_API_BASE=https://api.minimax.chat/v1` 和 `COREAD_MODEL=MiniMax-M2.7`，Gemini 可设置 `COREAD_MODEL=gemini-3-flash`。侧栏保存后，以数据目录下的 `inbox/model-settings.json` 为准。密钥保存在本机的私有文件中，不会回填到侧栏或写入 Chrome 存储。`agent/.env` 不会被修改。使用自定义 `COREAD_DATA_DIR` 时，两个进程请使用同一个绝对路径。

### 服务商配置参考

这些 `COREAD_*` 名称也可直接写入 `agent/.env`（模板为 `agent/.env.example`）。`COREAD_PROVIDER` 可省略，程序会根据 `COREAD_API_BASE` 自动判断：

| 服务商 | 配置 |
| --- | --- |
| OpenAI | `COREAD_PROVIDER=openai`、`COREAD_MODEL=gpt-4o` |
| Anthropic Claude | `COREAD_PROVIDER=claude`、`COREAD_MODEL=claude-sonnet-5-5` |
| Gemini（原生） | `COREAD_PROVIDER=gemini`、`COREAD_MODEL=gemini-3.6-flash` |
| Gemini（OpenAI 兼容） | `COREAD_API_BASE=https://generativelanguage.googleapis.com/v1beta/openai` |
| DeepSeek | `COREAD_PROVIDER=deepseek`、`COREAD_MODEL=deepseek-chat` |
| Kimi | `COREAD_PROVIDER=kimi`、`COREAD_MODEL=moonshot-v1-8k` |
| 通义千问 | `COREAD_PROVIDER=qwen`、`COREAD_MODEL=qwen-plus` |
| 智谱 GLM | `COREAD_PROVIDER=glm`、`COREAD_MODEL=glm-4-plus` |
| 腾讯混元 Hy4 | `COREAD_PROVIDER=hy4`、`COREAD_MODEL=hy4-flash`；默认使用 TokenHub，跨地域账户按控制台设置 `COREAD_API_BASE` |
| 腾讯混元（其他） | `COREAD_PROVIDER=hunyuan`、`COREAD_MODEL=hunyuan-turbos-latest` |
| MiniMax | `COREAD_PROVIDER=minimax`、`COREAD_MODEL=MiniMax-M3.1-Flash` |
| 豆包 / 火山方舟 | `COREAD_PROVIDER=doubao`、`COREAD_MODEL=你的接入点 ID` |
| 文心 / 千帆 | `COREAD_PROVIDER=baidu`、`COREAD_MODEL=ernie-4.0-8k` |
| 阶跃星辰 | `COREAD_PROVIDER=stepfun`、`COREAD_MODEL=step-2-16k` |
| 零一万物 Yi | `COREAD_PROVIDER=yi`、`COREAD_MODEL=yi-large` |
| Groq | `COREAD_PROVIDER=groq`、`COREAD_MODEL=llama-3.3-70b-versatile` |
| Mistral | `COREAD_PROVIDER=mistral`、`COREAD_MODEL=mistral-large-latest` |
| xAI Grok | `COREAD_PROVIDER=grok`、`COREAD_MODEL=grok-4.7` |
| OpenRouter | `COREAD_PROVIDER=openrouter`、`COREAD_MODEL=openai/gpt-4o` |
| Ollama（本地） | `COREAD_API_BASE=http://127.0.0.1:11434/v1`、`COREAD_MODEL=qwen2.5:7b-instruct` |

`claude`、`hy4`、`kimi`、`dashscope`、`glm`、`volcengine`、`ernie`、`grok` 等别名会自动映射到对应预设。火山方舟的模型名通常是控制台里的接入点 ID。Gemini 原生预设使用 `generateContent`；如需使用 OpenAI 兼容接口，请选表中的兼容地址。MiniMax 预设使用 `https://api.minimax.cn/v1` 和 `/text/chatcompletion_v2`；已有账号可通过 `COREAD_API_BASE` 保留原来的区域地址。可通过 `COREAD_MODEL` 指定账号可用的模型。本地地址可以省略密钥；云端服务必须填写。其他 OpenAI 兼容服务可以用 `COREAD_PROVIDER=custom`、`COREAD_API_BASE` 和 `COREAD_MODEL` 配置，接口路径不是 `/chat/completions` 时可用 `COREAD_API_PATH` 覆盖。

侧栏「测试连接」与 `npm run check-api` 只发送固定的连通性测试，不发送阅读记录或角色设定。命令显示耗时和故障提示，不打印密钥、接口地址、模型名或服务商响应。若要排查共读回复，可设置 `COREAD_DEBUG=1`；此时助手会在终端打印回复正文，分享终端日志前请先检查其中的阅读信息。要更换配对令牌，请停止接收端，移走令牌文件，重启后重新配对。

## 角色设定

点侧栏顶部的搭子名字，再点 **新建**。只填一个名字就能生成草稿，可以是真人、作品角色或自创名字。来源作品名可留空；它与当前共读的书无关。

- **添加参考**：可以写几句「希望怎么聊」，也可以贴公开链接或摘录。多个链接各占一行。微信读书中选段后点「共读 → 加入角色参考」，翻页或跨章节最多收集四段；可以在编辑器移除，生成时优先参考你选的场景。
- **审核草稿**：CoRead 用维基百科匹配不同语言的角色名，再寻找作品自己的 Wiki，优先看角色性格及有说话人、关系或场景标注的对白。有多个原型或版本时可以选来源；未能提炼读法时，可以补一段参考或直接写「灵感草稿」。公开链接读不到时可粘贴简介或摘录。Wiki 草稿有据可查的读法、说话方式和两组通过检查的样例时，才会标为「参考草稿」。保存前可以 **试聊** 新的选段，或在 **微调** 里改口吻和样例。
- **微调与试聊**：可写「像熟朋友，少安慰；不同意就指出哪句话；别总用问题收尾」。填写「性格与说话方式」后按这段设定接话；留空才用默认语气。用同一段文字比较几种口吻，未保存的改动也可以试聊。试聊只用当前设定和填写的选段，不读取或写入共读对话。
- **角色记忆**：虚构往事塑造角色的视角；共读记忆记录和你聊过的事。可以直接编辑，也可以从一条回复点「提炼记忆」，确认后加入和保存。退出时不会自动改写阅读画像或口吻；旧画像和口吻仍可供未自定义的默认搭子使用。

保存后的角色以名字为标题。点「重命名」可修改名字；点「编辑其他角色」可打开另一位角色的设定，点「切换到此角色」才会更换共读搭子。旧回复仍显示当时的名字；每个角色只延续自己在当前章节的对话。偶尔留言也会用当前角色的口吻；切换搭子后要先分享新选段。

## 偶尔留言

默认关闭。在侧栏开启「偶尔留言」后，先分享一个选段并收到回复。仍在同一本书的同一章节、阅读位置和对话均安静至少 **1 分钟** 时，搭子才可能就最近 30 分钟分享的选段留一句新看法。它可以跳过没有新意的留言。两条留言至少间隔 **15 分钟**，每天最多 **2 条**，只出现在侧栏。翻页或发送新消息会推迟留言；切换标签或关闭开关会取消待发留言。

## 阅读边界与数据

- 当前书的讨论使用你明确分享的选段，以及同书同章节的近期对话。浏览器里的章节与位置只用于确定对话归属和判断是否适合留言。模型提示要求避免剧透；模型仍可能出错。
- 选段和对话保存在本机 `receiver/inbox/`，讨论摘记保存在 `receiver/books/`。升级不会删除旧记录；旧版未绑定书籍的聊天可以在离开阅读页后从侧栏查看。CoRead 不会在微信读书发布划线或想法，也不再抓取章节正文或读取旧章节缓存。
- 角色、头像和已保存的记忆保存在 `receiver/inbox/characters.json`。所配置的模型服务会收到请求所需的选段、对话及角色文字设定。默认搭子可能引用其他书中有成功回复可追溯的相关摘记；旧摘记仍保存在本机，可以用 `node agent/scripts/recall.js <关键词>` 查找。主动留言只以你分享的选段、附言及该选段的直接回复为依据；头像不发给模型。生成、试聊与提炼记忆的临时文件由运行中的共读助手在请求超过五分钟后清理。如果希望模型处理也留在本机，使用本地模型接口。
- 联网生成时，公开资料站点可能收到角色名和来源作品名，指定网页会收到普通的公开网页请求。微信读书选段留在当前 Chrome 窗口的参考列表，直到移除、保存使用这些选段的草稿或关闭窗口。网页和参考选段只用于角色生成，不会作为共读对话或记忆发送。
- 随附的 Chrome 扩展连接 `127.0.0.1:7239`，使用扩展时请让接收端监听该端口。历史和写入接口限制浏览器跨来源访问。`agent/.env`、阅读记录和个人画像由 `.gitignore` 排除。

`npm run coldstart` 是可选的阅读画像导入，与正常启动无关。配置 `WEREAD_API_KEY` 后，它会读取微信读书的书架、笔记概况和划线样本。命令使用与助手相同的模型设置，在读取前显示已经确认的接口和模型，在发送样本前再次检查确认状态。若获取划线时遇到限流，会用已取得的样本继续生成。生成成功后，结果会覆盖 `agent/profile.md`。终端不显示密钥、阅读内容或服务商返回的详情。

## 可选：SQLite 对话存储试用

默认仍用 JSONL（Node.js 22.9+）。SQLite 试用需要 Node.js 22.13+；如果该版本仍将 `node:sqlite` 放在实验开关后，用 `NODE_OPTIONS=--experimental-sqlite` 启动下面的命令和两个进程。

1. 停止接收端和共读助手。在项目根目录运行 `node receiver/scripts/storage.js import`。原 JSONL 不会改动。若使用自定义数据目录，在导入、导出及两个进程中都将 `COREAD_DATA_DIR` 设为**同一个绝对路径**。
2. 将 `COREAD_STORAGE=sqlite` 同时用于 `node receiver/index.js` 和 `cd agent && npm start`。扩展和配对令牌继续使用原有设置。切换后不要在该目录运行旧版进程。
3. 若需用当前版本退回 JSONL，先停止两个进程，再运行 `node receiver/scripts/storage.js export-legacy /绝对路径/新目录`。目标目录必须尚不存在。导出包含对话、摘记、队列位置、角色、配对文件及侧栏模型设置（含密钥），请作为私人备份保管。环境变量、`agent/.env` 和旧阅读画像不在导出范围内。去掉 `COREAD_STORAGE=sqlite`，让两个进程的 `COREAD_DATA_DIR` 都指向新目录后启动。
4. 若同时退回 **0.6.1**，先在当前版本处理完等待中的请求，再停止两个进程。SQLite 使用 `export-legacy /绝对路径/新目录 --for-0.6.1`：有未处理的请求时会拒绝导出，旧版也不会收到未处理的角色任务。JSONL 同样要等队列清空，并用数据目录副本去掉 `inbox/character-jobs` 后再启动旧版。0.6.1 忽略侧栏的模型设置和发送确认。启动旧助手前，在它自己的 `agent/.env` 或环境变量中明确配置并核对接口地址、模型和密钥。不要让旧助手读取含待处理请求的私人备份。

基于 [lexielin99-code/CoRead-weread](https://github.com/lexielin99-code/CoRead-weread)。上游 README 标注 MIT；完整许可证及版权声明待确认。
