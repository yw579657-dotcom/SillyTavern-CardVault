# Card Vault — 角色卡冷热分离（SillyTavern 服务端插件）

把不常玩的角色卡搬出 `characters` 目录、存进独立冷库，在角色面板里用一面卡片墙翻看、预览正文、随时一键搬回。
**冷库里的卡酒馆完全不加载** —— 不进角色列表、不参与磁盘缓存、不拖慢刷新。

> 中文说明为主，英文见 [README.en.md](README.en.md)。
> 本项目是社区插件，非 SillyTavern 官方项目。

---

## 为什么值得装

酒馆的 `/api/characters/all` 会扫 `characters` **顶层**的每一个 `.png`，每张读一次元数据（约 2 ms/张）。卡越多，每次刷新越慢：

| 卡数 | 列表刷新 |
|---|---|
| 700 张 | 约 1.5 s |
| 2000 张 | 约 4 s（真机实测中位 **3.80 s**） |
| 3000 张 | 约 7 s |
| 5000 张 | 约 12 s |

把老卡搬走后，热库恒定在几百张，刷新就一直是 1~2 秒。真机一组对照（1993 张的库）：

| 指标 | 分库前 | 分库后（热库 683 / 冷库 1310） |
|---|---|---|
| 角色列表中位响应 | 3.80 s | **2.19 s** |
| 列表响应体积 | — | **−77%** |
| 每日备份体积 | 全量 | **−694 MB** |

⚠ 说清楚：**它省的是刷新时间、冷启动、备份体积和找卡的整洁度，不是内存。**
酒馆在 `useDiskCache` 命中时本来就不把卡内容常驻内存，进程内存前后都差不多。

**判断标准**：卡过 1000 张，它有用；只有两三百张，装不装都行。

---

## 功能

- **冷热双库同屏**：角色管理按钮行一个 🗄 图标，打开就是两面库，标签直接切。
- **双向搬**：冷库「↑ 取回」、热库「↓ 存冷库」，点卡片按钮就行，不用从几千张的下拉框里挑名字。
  取回后**不用刷新页面**，列表当场出现；聊天和输入框里没发出去的字都不丢。
- **批量扫描**：「扫描从未聊过的卡」先报数量与体积、列卡名，确认后才搬。
- **点封面预览正文**：描述 / 性格 / 场景 / 开场白 / 对话示例 / 系统提示 / 后置历史 / 作者注释 / 标签 / 备用开场白 / 世界书条目名。
  长文折叠，纯只读 —— 不搬卡、不开聊、不改文件、不写索引。
- **立即开聊**：冷库卡「取回并打开」、热库卡「▶ 立即打开」，都能一步进聊天。
- **封面缩略图**：200×300 JPEG，落盘缓存 + 浏览器缓存 1 天。实测 12.4 MB 的卡 → **15.3 KB**、首次 1 ms、再次 0 ms。
- **搜索只认卡名**：不匹配文件名/作者/标签；带中文输入法判断（拼音敲到一半不发请求）。
- **排序跟着库走**：冷库按入库时间 / 名字 / 体积；热库按名字 / 最近添加 / 最近聊天。
- **按账号隔离**：每个酒馆账号一套独立冷库，互相看不见、同名不冲突。
- **零第三方依赖**：后端单文件（约 35 KB），只用 `node:fs` `node:path` `node:zlib`。

---

## 安装

> ⚠ **前后端是两件事，缺一不可。**
> 酒馆的「安装扩展」只能装**前端**（浏览器里那面卡片墙）。后端要单独拷一个文件、开开关、重启酒馆。
> 只装前端不会报错，现象是：面板打得开、封面和列表全是空的（拉不到数据）。

### 1. 前端：酒馆里直接装（推荐）

「扩展程序」→「安装扩展程序」，填仓库地址：

```
https://github.com/yw579657-dotcom/SillyTavern-CardVault
```

刷新页面即生效。

手动装也行：把仓库根的三个文件（`manifest.json` `index.js` `style.css`）放进
`<SillyTavern>/public/scripts/extensions/third-party/<任意目录名>/`。
目录名随意，但必须在 `third-party/` 下一层 —— `index.js` 按 `../../../../script.js` 找酒馆前端，层级不能变。

### 2. 后端：粘贴一条命令

```bash
curl -fsSL https://raw.githubusercontent.com/yw579657-dotcom/SillyTavern-CardVault/main/install.sh \
  | bash -s -- /path/to/SillyTavern
```

它会：备份 `config.yaml` → 把 `enableServerPlugins` / `enableUserAccounts` 置 true → 下载后端到
`plugins/card-vault/index.mjs` → 重启酒馆 → 自检（未登录返回 401/403 说明插件已挂上，404 说明没挂）。
Docker 部署加 `--docker <容器名>`（要求酒馆目录是挂载卷）；想先看它要干什么加 `--dry-run`。

<details>
<summary>不想跑脚本，手动三步</summary>

```bash
mkdir -p <SillyTavern>/plugins/card-vault
curl -fsSL https://raw.githubusercontent.com/yw579657-dotcom/SillyTavern-CardVault/main/backend/index.mjs \
  -o <SillyTavern>/plugins/card-vault/index.mjs
# 然后在 config.yaml 里手动开 enableServerPlugins: true 与 enableUserAccounts: true，再重启
```

</details>

- 后端目录名**必须**是 `card-vault` —— 插件 id 固定，接口前缀就是 `/api/plugins/card-vault`，改名前端就找不到后端。

### 3. 开两个开关（脚本已自动做，手动装才需要）

`<SillyTavern>/config.yaml`：

```yaml
enableServerPlugins: true    # 后端插件（必需）
enableUserAccounts: true     # 按账号分库（必需：靠 req.user.profile.handle 定位各自冷库）
```

### 4. 重启酒馆

后端 `.mjs` **必须重启**才生效（不是热加载）。重启后端口重新监听要十几秒，别急着判失败。
前端刷新页面即生效。

### 5. 确认

角色管理面板的按钮行最右出现 🗄。点开能看到两个标签 `📦 冷库` / `🔥 热库`。

---

## 配置

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `CARD_VAULT_ROOT` | Windows `D:/card-vault`；其他 `/opt/card-vault` | 冷库根目录 |

写进 systemd 的 `Environment=` 或启动脚本里即可。目录会在首次使用时自动创建。

---

## 数据放在哪

```
<CARD_VAULT_ROOT>/users/<handle>/
        cold/                冷卡 PNG（文件名与原 avatar 完全一致）
        thumbs/              缩略图缓存（200×300 JPEG）
        vault-index.json     卡名 / 标签 / 体积 / 入库时间索引
        vault-log.jsonl      每次 freeze/thaw 的审计日志（只追加）
```

- `<handle>` 是酒馆账号名（`req.user.profile.handle`）。
- **冷库不是备份**：它和热库在同一块盘上。要备份就备份整个账号目录。
- 搬卡只搬 `.png` 本身；`chats/` 里的聊天记录不跟着走，取回后历史还在。

---

## HTTP 接口

前缀 `/api/plugins/card-vault`，全部要求已登录。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/status` | 冷/热库计数、冷库路径 |
| GET | `/list?q=&sort=&page=&pageSize=` | 冷库分页列表 |
| GET | `/thumb?file=<name>&full=1` | 缩略图；`full=1` 返回原图 |
| GET | `/card?file=<name>` | 只读解析卡正文（预览用） |
| POST | `/freeze` | 热 → 冷（单张或批量） |
| POST | `/thaw` | 冷 → 热 |
| POST | `/scan-unplayed?minAgeDays=N` | 扫描可搬的卡（只报数，不动手） |

文件名一律过白名单校验（只接受 `.png`、拒绝 `../`）；取不到登录账号时直接报错，**不会**退化成公用库。

---

## 升级 / 回退 / 卸载

- **升级前端**：在「扩展程序」里对本扩展点「更新」（`git pull`），然后刷新页面。
  上游酒馆给 `public/` 静态文件发的 `maxAge` 是 **0**（不缓存），所以正常刷新生效；
  **如果你的酒馆自己改过 `express.static` 的 `maxAge`（设成 1 天之类），pull 完要按 Ctrl+F5**，
  否则手机上最长一天还看到旧文件。
- **升级后端**：重新拉一次 `backend/index.mjs` 覆盖 `plugins/card-vault/index.mjs`，然后 `systemctl restart sillytavern`。
- **回退**：把备份的旧 `index.mjs` / 旧前端放回去，重启。冷库数据是纯文件 + JSON，前后端版本不影响取回。
- **卸载**：先把冷库卡全部「取回」，确认角色列表和历史都能打开，再删两个目录。

---

## 已知限制

- 冷库里的卡**不在**酒馆角色列表里，找卡要打开这个面板翻（支持搜索/排序/分页）。
- 正在聊的那张卡别搬 —— 搬走即刻从列表消失。
- 冷库与热库同盘，不是备份方案。
- 缩略图依赖酒馆自带的 `pngjs` / `jpeg-js`（`await import` 解析）；取不到时**退回原图**，只变慢不报废。
- 超大图（> 20 M 像素）不生成缩略图，直接给原图。
- 预览只给世界书**条目名**，不给条目正文（几千条正文一次吐到手机上不现实）。
- 实测基线：SillyTavern **1.19.0**、Node 18+。其他版本未逐一验证。

---

## 开发

```
install.sh              后端一键安装脚本（备份 config.yaml / 开开关 / 下载 / 重启 / 自检）
backend/index.mjs       服务端插件（ESM，零依赖）→ <ST>/plugins/card-vault/index.mjs
manifest.json           前端扩展（仓库根 = 扩展根，酒馆可直接 clone 安装）
index.js                （ESM，import 酒馆 script.js）
style.css
```

```bash
node --check backend/index.mjs          # 语法
cp index.js /tmp/x.mjs && node --check /tmp/x.mjs
```

---

## 许可

代码采用 [MIT](LICENSE)。角色卡及其中的图片、文本归各自作者所有，不在本项目许可范围。
详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
