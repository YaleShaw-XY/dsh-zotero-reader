# dsh-zotero-reader

DeepSeek Harness（DSH）侧的 Zotero 桥接插件：**没有它，Zotero 里的 DeepSeek Harness 侧栏连不上 DSH**。

它装在 DSH 的 profile 里（不是 Zotero 插件），负责三件事：

1. 注册 9 个模型侧 `zotero_*` 工具（读当前阅读位置、读 PDF 全文、开阅读器、读写条目笔记、插批注）；
2. 起一个只监听 `127.0.0.1` 的 sidecar，接收 Zotero 侧发来的「开会话 / 提问」；
3. 把 DSH 网页地址（含登录 token）、sidecar 地址与 token 写成 `host.json`，让 Zotero 侧栏能直接加载并绑定到这篇文献的会话。

> Zotero 侧插件是另一个仓库：[YaleShaw-XY/zotero-dsh-reader](https://github.com/YaleShaw-XY/zotero-dsh-reader)（`.xpi`，manifest id `dsh-zotero-reader@dsh.local`）。两个都装才可用。

## 安装

要求：DSH 桌面版（开发时 0.2.2-rc.5）、Node ≥ 22、Zotero 侧插件已装并开着「允许此电脑上的其他应用与 Zotero 通讯」（默认端口 23119）。

### 方式 A：命令行（推荐）

先把本仓库放到一个固定目录（下文用 `D:\plugins\dsh-zotero-reader` 举例），然后在 DSH 里执行：

```powershell
dsh plugin install file:D:\plugins\dsh-zotero-reader
```

### 方式 B：手改 profile

编辑 `%USERPROFILE%\.dsh\profiles\desktop\package.json`：

```json
{
  "dependencies": { "dsh-zotero-reader": "file:D:/plugins/dsh-zotero-reader" },
  "dsh": { "profile": { "bundles": ["…", "dsh-zotero-reader"] } }
}
```

然后重启 DSH。装好后 `~/.dsh/dsh-zotero-reader/host.json` 应出现，日志里有一行 `dsh-zotero-reader <version>: 9 zotero_* tools registered`。

### 从 Release 安装

[Releases](https://github.com/YaleShaw-XY/dsh-zotero-reader/releases) 里的 `dsh-zotero-reader-<版本>.zip` 解压到一个目录即可，目录里就是 `package.json` / `index.js` / `src/`。

## 配置（DSH 插件设置里）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `zoteroBaseUrl` | `''` | Zotero 本地 API 地址，空 = 自动探测 `127.0.0.1:23119` |
| `zoteroTokenPath` | `''` | Zotero 侧 bridge token 文件，空 = 自动扫描 Zotero profile 下的 `dsh-zotero-reader/bridge-token` |
| `guiUrl` | `''` | 手动指定 DSH 网页地址（含 token），空 = 向宿主拿登录后的地址 |
| `writeEnabled` | `true` | 是否允许写 Zotero（笔记 / 批注 / 删除笔记） |
| `promptMeta` | `once` | 文献元数据带几次：`once` / `always` / `off` |
| `promptPageText` | `auto` | 本页文字层：`auto`（整页或没选区时才带）/ `always` / `off` |
| `promptContextChars` | `160` | 选区前后文各带多少字符 |

## 注册的模型工具

| 工具 | 作用 |
| --- | --- |
| `zotero_status` | 连接诊断：Zotero 在不在、版本、当前阅读器状态 |
| `zotero_current_context` | 用户此刻在读什么：条目元数据、页码、选中文字、附件 key |
| `zotero_get_text` | 读 PDF 全文或指定页（`page` / `offset` / `maxChars`） |
| `zotero_open_reader` | 在 Zotero 里打开条目，可跳页 |
| `zotero_list_notes` | 列条目下的笔记（key、标题、修改时间、字数） |
| `zotero_read_note` | 读一条笔记 |
| `zotero_write_note` | 新建或替换/追加笔记，markdown 里的 `$$…$$` / `$…$` 会转成 Zotero 原生公式节点 |
| `zotero_delete_note` | 删一条笔记（按 noteKey） |
| `zotero_insert_annotation` | 把 markdown 插成 PDF 页面上的富文本批注卡片 |

## 架构

```
Zotero 插件侧栏 ──读 host.json──> DSH 网页 URL（带 token） → 内嵌 <browser> 打开会话
Zotero 插件 ──POST /open /ask（x-dsh-zotero-reader-token）──> 本插件 sidecar（127.0.0.1:随机端口）
DSH 会话 ──zotero_* 工具──> Zotero 本地 API 127.0.0.1:23119（x-dsh-zotero-token）
```

## 文件

```
index.js             host 入口：Config、sidecar handlers（debug/state/session/open/ask）、工具注册、host.json 发布
client.js            浏览器侧：监听 #session= / postMessage，调 uiWorkspace.openSession()
cordis.patch.yml     bundle patch（往 profile 里插入 dsh-zotero-reader 条目）
src/state.js         ~/.dsh/dsh-zotero-reader/ 下的 host.json、state.json、shots/、bridge.log
src/zotero.js        找 Zotero profile 的 bridge-token、探测端口、调 /dsh-zotero-reader/* 端点
src/sessions.js      按条目绑定会话、拿带 token 的 GUI URL、向会话发消息
src/message.js       把元数据 / 页码 / 选区 / 上下文组装成提问消息
src/sidecar.js       只限回环的 HTTP sidecar（随机 token，每次启动重新生成）
src/tools.js         9 个 zotero_* 工具定义（output schema + render）
src/guidance.js      给会话注入的 Zotero 使用说明（system prompt 片段）
src/transcript.js    读会话最后一轮回答
```

## 状态文件（`~/.dsh/dsh-zotero-reader/`）

| 文件 | 内容 |
| --- | --- |
| `host.json` | 版本、pid、`gui.url`、`sidecar.{url,port,token}` —— Zotero 侧靠它连过来 |
| `state.json` | 条目 key → 会话 id 的绑定 |
| `shots/` | Zotero 发来的截图（DSH 用 read 工具读） |
| `bridge.log` | 诊断日志 |

## 排错

| 现象 | 处理 |
| --- | --- |
| DSH 里看不到 `zotero_*` 工具 | 确认 bundle 在 `dsh.profile.bundles` 里且已重启 DSH；用 `zotero_status` 看连接 |
| Zotero 侧栏提示未连接 | 确认 `~/.dsh/dsh-zotero-reader/host.json` 存在、DSH 在运行；重新加载 bundle |
| 工具报「未检测到 Zotero 插件」 | Zotero 侧没启动 token 文件；打开 Zotero 一篇 PDF 再试 `zotero_status` |
| 工具报 `bad-token` | Zotero 重启后 token 会重写；重新调 `zotero_status` 让本插件重新探测 |

## 版本

- `0.1.6` — 当前版本：提示词瘦身（`promptMeta=once`、`promptPageText=auto`、`promptContextChars=160`）、批注/笔记图片支持、按条目会话绑定与失效自动重建。

## License

MIT（见 [LICENSE](LICENSE)）。
