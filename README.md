# CoRead — 微信读书共读搭子

在桌面 Chrome 里，一边用微信读书看书，一边在原生侧栏聊天。选一段想聊的话，点「共读」，可以附上自己的第一反应。搭子会从选段里挑一个细节，给出自己的读法。你也可以直接在侧栏接着聊。

## 开始共读

需要 **Node.js 22.9+**、**桌面 Chrome 127+** 和一个支持 OpenAI Chat Completions 的模型接口。扩展不适用于 Android 上的 Chrome 或微信读书 App。

```bash
git clone https://github.com/rainmanpumpkin/CoRead-weread.git
cd CoRead-weread
node receiver/index.js
```

另开一个终端，从项目目录启动共读助手：

```bash
cd agent
cp .env.example .env   # 已有 .env 时跳过
# 编辑 .env：设置 COREAD_API_KEY、COREAD_API_BASE 和 COREAD_MODEL
npm start
```

例如，`COREAD_API_BASE=https://api.openai.com/v1` 搭配 `COREAD_MODEL=gpt-4o`。使用本地 Ollama 时，接口可以填 `http://127.0.0.1:11434/v1`，密钥填 `ollama`，模型填本机已安装的名称。

1. 打开 `chrome://extensions/`，开启「开发者模式」并「加载已解压的扩展程序」，选择本项目的 `extension/` 目录。如果在升级旧版，重新加载扩展后也要刷新阅读页。
2. 打开 [微信读书网页版](https://weread.qq.com/) 并进入一本书。从 Chrome 工具栏打开 **CoRead** 侧栏。
3. 在正文里选段，选择「共读」并发送；也可以在侧栏发消息。发送失败时草稿会留在输入框；发送成功但模型未回复时，可用消息旁的「重试」。

## 偶尔留言

默认关闭。在侧栏开启「偶尔留言」后，先分享一个选段并收到回复。仍在同一本书的同一章节、阅读位置和对话均安静至少 **1 分钟** 时，搭子才可能就最近 30 分钟分享的选段留一句新看法。它可以跳过没有新意的留言。两条留言至少间隔 **15 分钟**，每天最多 **2 条**，只出现在侧栏。翻页或输入新消息会推迟留言；切换标签或关闭开关会取消待发留言。

## 阅读边界与数据

- 当前书的讨论使用你明确分享的选段，以及同书同章节的近期对话。浏览器里的章节与位置只用于确定对话归属和判断是否适合留言。模型提示要求避免剧透；模型仍可能出错。
- 选段和对话保存在本机 `receiver/inbox/`，讨论摘记保存在 `receiver/books/`。升级不会删除旧记录；旧版未绑定书籍的聊天可以在离开阅读页后从侧栏查看。CoRead 不会在微信读书发布划线或想法，也不再抓取章节正文或读取旧章节缓存。
- 所配置的模型服务会收到请求所需的选段、对话和相关摘记。主动留言只使用所分享的选段、附言及该选段的直接回复。如果希望模型处理也留在本机，使用本地模型接口。
- 本地接收端监听 `127.0.0.1:7239`，历史和写入接口限制浏览器跨来源访问。`agent/.env`、阅读记录和个人画像由 `.gitignore` 排除。

MIT · 基于 [CoRead-weread](https://github.com/lexielin99-code/CoRead-weread)
