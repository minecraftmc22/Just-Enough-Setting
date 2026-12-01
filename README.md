# Just Enough Setting

<img src="assets/icon.png" alt="Just Enough Setting 图标" width="96">

Folia 播放器的模组（mod id `just-enough-setting`）。把系统媒体（Windows SMTC / 媒体浮窗）的标题栏、歌手栏、
专辑栏、浏览器标签页标题，以及 Steam 好友列表里那句「正在玩」，交给同一套可拖拽的片段列表自由编排：歌曲名、
歌手、专辑、歌词、翻译、逐词歌词、播放时长（已播放 + 进度条 + 总时长，模板可改）、自定义网站名与连接符
（连接符可以就是一个空格）；歌词延迟可自动精确排期到行时间戳，也可手动 ±3 秒；带快速预设、JSON 导入导出与
实时诊断面板。1.4.x 起另带一套局域网手机遥控：面板里打开服务并显示二维码，手机扫码配对后即可控制播放、
看封面与滚动歌词。

系统媒体三行与窗口标题是 Folia 自己的界面状态，不是它给模组的接口：模组默认一次都不碰，需要你在模组面板里
明确同意之后才接管，随时可以撤销并还原。

这个仓库是**版本归档**，不是开发仓库。每个 `v*` 目录都是一份完整、可直接安装的模组快照，按当时的原样保存，
不再改动。

## 版本

| 目录 | 版本 | 归档日期 | 宿主契约 | 权限 | 入口 | 文件数 | 体积 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| [`v1.1.0/`](v1.1.0) | 1.1.0 | 2026-10-14 | Folium 1 | `ui.stage` | 仅客户端 | 12 | 156 KB |
| [`v1.1.1/`](v1.1.1) | 1.1.1 | 2026-10-14 | Folium 1 | `ui.stage` | 仅客户端 | 12 | 156 KB |
| [`v1.2.2/`](v1.2.2) | 1.2.2 | 2026-10-14 | Folium 1 | — | — | 1 | 12 KB |
| [`v1.2.3/`](v1.2.3) | 1.2.3 | 2026-11-11 | Folium 1 | `ui.stage` + `filesystem.data` | `index.cjs` + 客户端 | 34 | 8.5 MB |
| [`v1.2.4/`](v1.2.4) | 1.2.4 | 2026-11-11 | Folium 2 名字就绪（清单仍写 1） | `stageLayers` + `filesystem.data` | `index.cjs` + 客户端 | 37 | 8.8 MB |
| [`v1.3.0/`](v1.3.0) | 1.3.0 | 2026-11-12 | Folium 2 名字就绪（清单仍写 1） | `stageLayers` + `filesystem.data` | `index.cjs` + 客户端 | 38 | 9.1 MB |
| [`v1.3.1/`](v1.3.1) | 1.3.1 | 2026-11-12 | Folium 2 名字就绪（清单仍写 1） | `stageLayers` + `filesystem.data` | `index.cjs` + 客户端 | 38 | 9.1 MB |
| [`v1.4.1/`](v1.4.1) | 1.4.1 | 2026-12-01 | Folium 2 名字就绪（清单仍写 1） | `stageLayers` + `filesystem.data` + `playback.control` | `index.cjs` + 客户端 | 44 | 9.2 MB |
| [`v1.5.0/`](v1.5.0) | 1.5.0 | 2026-12-01 | Folium 2 名字就绪（清单仍写 1） | `stageLayers` + `filesystem.data` + `playback.control` | `index.cjs` + 客户端 | 44 | 9.2 MB |
| [`v1.6.0/`](v1.6.0) | 1.6.0 | 2026-12-01 | Folium 2 名字就绪（清单仍写 1） | `stageLayers` + `filesystem.data` + `playback.control` | `index.cjs` + 客户端 | 44 | 9.2 MB |
| [`v1.6.1/`](v1.6.1) | 1.6.1 | 2026-12-01 | Folium 2 名字就绪（清单仍写 1） | `stageLayers` + `filesystem.data` + `playback.control` | `index.cjs` + 客户端 | 44 | 9.2 MB |
| [`v1.6.2/`](v1.6.2) | 1.6.2 | 2026-12-01 | Folium 2 名字就绪（清单仍写 1） | `stageLayers` + `filesystem.data` + `playback.control` | `index.cjs` + 客户端 | 45 | 9.2 MB |
| [`v1.6.3/`](v1.6.3) | 1.6.3 | 2026-12-01 | Folium 2 名字就绪（清单仍写 1） | `stageLayers` + `filesystem.data` + `playback.control` | `index.cjs` + 客户端 | 45 | 9.2 MB |
| [`v1.6.4/`](v1.6.4) | 1.6.4 | 2026-12-01 | Folium 2 名字就绪（清单仍写 1） | `stageLayers` + `filesystem.data` + `playback.control` | `index.cjs` + 客户端 | 47 | 9.3 MB |

「归档日期」取自本机备份目录的时间戳，不是发布日期。每个版本对应一个同名的 git 标签（`v1.1.0` … `v1.6.4`），
标签指向「加入该版本」的那次提交。

## 各个版本

### v1.1.0 — 只有客户端

最早的形态：SMTC 三行 + 浏览器标签页标题的片段编排，纯客户端模组，没有主进程入口，也就没有 Steam 部分。
`mod.json` 的 `name` 此时还是「Just Enough Setting（SMTC）」。

### v1.1.1 — 同一条线上的修订

仍然只有客户端。相对 1.1.0，`client.mjs`、`lib/`（clock、compose、config、controller、i18n）与 `ui/`
（diagnostics、fragment-list、panel）都有改动，是 1.1.x 这一代最完整的一版。

### v1.2.2 — 增量备份，不是完整模组

这一版在本机只留下了**一个文件** `compose.mjs`（`lib/compose.mjs` 当时代的版本）。当时的备份习惯是「只备份
动过的文件」，所以没有整包可归档。

这个目录**不能直接安装**，它只用于考证 `compose.mjs` 在 1.2.2 时的样子。要跑 1.2.x，请用 `v1.2.3/`。
目录里刻意没有放额外的说明文件，保持快照原样。

### v1.2.3 — 加入 Steam

开始有主进程入口 `index.cjs`，直连 Steam 网络（登录你自己的账号，把状态报成非 Steam 游戏），因此新增
`filesystem.data` 权限用于存放刷新令牌。也是第一版带 `steam/vendor.cjs` 打包产物与 `steam/system.pem` 的
完整包。这是迁移到 Folium 2 之前的最后一版。

### v1.2.4 — Folium 2 适配

功能与 1.2.3 一致，改动全部是跟着 Folium 2 的改名走（见下节）。清单里 `folium` 仍写 `1`，因为当前参考构建的
`FOLIUM_VERSION` 仍是 `{ major: 1, minor: 9 }`，而 `validateManifest` 要求 major 严格相等——写 `2` 会被直接
拒绝加载。换成 major 2 的宿主时，只需要把这一行改成 `2`，代码不用再动。

相对 1.2.3 改动的文件：`mod.json`、`client.mjs`、`index.cjs`、`lib/clock.mjs`、`lib/config.mjs`、
`lib/controller.mjs`、`steam/connector.mjs`、`ui/diagnostics.mjs`，另加市场介绍图 `preview.png`（见下节）。

提交到模组市场前还改了一处目录布局：`steam/node_modules/lzma` 换成 `steam/deps/lzma`，`vendor.cjs` 里那句
`requireWithFallback("lzma-native", "lzma")` 改成指向 `./deps/lzma`。原因见下节。

归档 1.2.4 时还补了许可证文件：`LICENSE`（AGPL-3.0 全文）与 `steam/THIRD-PARTY-NOTICES.md`（bundle 里 41 个
第三方包的许可证原文）。两者都在模组目录里，会跟着签名包一起分发。

### v1.3.0 — 接管改为「用户同意后才生效」

1.2.4 里有两处上架审查不接受的写法：`lib/media-session.mjs` 用 `Object.defineProperty` 替换
`MediaSession.prototype.metadata` 的 setter，`lib/controller.mjs` 直接写 `document.title`。两处改的都是
Folia 自己的界面状态，不是它给模组的接口。

1.3.0 没有换实现（要沿用宿主发布的封面、并在宿主每次发布时接管，只能在这一层拦），而是把这两条输出整体挂到
**一次性的用户同意**上：

- **默认不接管**：没同意时一次都不碰——不装拦截、不写 `document.title`，面板上写宿主的那三个开关压暗且不吃指针；
- 面板顶部新增「接管范围（需要你同意）」，写明改的是哪两处、为什么需要同意；点「我了解，允许接管」并二次确认后才生效；
- 同意记在渲染进程的 `localStorage`（`lib/consent.mjs`），**不进配置导出，也不会被导入的配置顶替**——否则别人分享
  一份配置就等于替你点了同意；
- **随时可撤销**：撤销的那一刻把原型方法、宿主最后发布的 metadata 三行与标题一起还原，诊断面板会显示「未接管」。

其余功能（片段编排、歌词延迟、逐词、进度条、预设、导入导出、诊断、Steam）不变。相对 1.2.4 改动的文件：
`mod.json`、`client.mjs`、`lib/config.mjs`、`lib/controller.mjs`、`lib/i18n.mjs`、`lib/media-session.mjs`、
`ui/panel.mjs`、`ui/diagnostics.mjs`，新增 `lib/consent.mjs`；`preview.png` 换成 1.3.0 的版本。

### v1.3.1 — 版本号前进，Steam 产物改为可复现

功能代码与 1.3.0 **完全相同**，只有三处变化：

1. `mod.json` 与 `lib/config.mjs` 的版本号改成 1.3.1；
2. 仓库根新增 `.steam-bundle/`（`package.json`、`package-lock.json`、`build.mjs`、`README.md`）：把
   `steam/vendor.cjs` 的生成环境钉死，`cd .steam-bundle && npm ci && cd .. && node .steam-bundle/build.mjs`
   就能逐字节重建产物。这个目录在模组目录**外面**，不会被签名包收录。
3. `steam/vendor.cjs` 因此用这棵干净的依赖树重打了一次（包集合与旧产物一致，8,281,869 B）。

重打的原因：原来的产物来自开发仓库里混着宿主依赖的 `node_modules`，从本仓库内复现不出来。现在
`THIRD-PARTY-NOTICES.md` 的「产物中的版本」一列与 `.steam-bundle` 的 lock 一一对应，共 43 个包
（旧表是 41 行——`psl` 与 `zstddec` 的产物模块是 `.cjs`，此前被提取脚本漏掉，两行都已补上并附原文）。
`preview.png` 换成带 1.3.1 徽标的同一张图。

### v1.4.1 — 手机遥控

在局域网里起一个遥控服务：电脑端的面板多出一个整页（1.5.0 起统一叫「JES」），打开服务后显示二维码，手机 App
（[`folia-remote`](https://github.com/minecraftmc22/folia-remote)）扫码配对，就能播放/暂停、切歌、拖进度条，
并看到封面、歌曲信息与滚动歌词。

- **配对不是靠局域网广播，是靠一次性配对码**：二维码里是一个 `fmp://<ip>:<port>/<6 位码>` 深链，配对码
  5 分钟过期、用过一次就作废；手机 `POST /api/pair` 换一个 64 位十六进制的会话 token，之后 WebSocket
  （`/ws?token=…`）与所有 HTTP 接口都认这个 token。没配对的设备拿不到任何播放信息。
- **服务只监听、不外连**：`remote/server.cjs` 起的是本机 HTTP + WebSocket，用 `os.networkInterfaces()`
  挑局域网地址（`192.168/10./172.16-31` 加分，`169.254` 与 Hyper-V / VMware / WSL / Docker / Tailscale
  等虚拟网卡减分），面板上会把其余候选地址也列出来，主地址连不上时可以手输。
- **新权限 `playback.control`**：遥控要真的控制播放，`lib/remote-bridge.mjs` 就是把这些命令转成
  `folium.playback.toggle / play / pause / next / previous / seek / setVolume`。没有这个权限时遥控服务
  照常起来，但控制按钮发下去不会有效果。
- **协议分两类消息**：`kind: "state"` 是全量快照（歌曲 / 播放状态 / 进度 / 时长 / 封面 / 歌词），
  `kind: "position"` 是每秒一次的轻量进度包，只带 `position` 与 `state`。分开是因为手机上不能拿进度包当
  全量状态解析——那会把歌曲与歌词一起清空。
- **歌词推动时机**：换歌时先只推 `state`（不带旧歌词），等 `lyrics.loaded` 再推词；每行除了 `words` 还带
  `fullText`，`words` 里补回了词间空格（`alignWordsToLine`），所以西文歌词不会粘成一个词。

相对 1.3.1 改动的文件：`mod.json`、`client.mjs`、`index.cjs`、`lib/config.mjs`、`lib/i18n.mjs`、
`ui/panel.mjs`；新增 `lib/remote-bridge.mjs`、`remote/pairing.cjs`、`remote/server.cjs`、`remote/ws.cjs`、
`ui/qr.mjs`、`ui/remote-section.mjs`。`preview.png` 与 `steam/` 未变。

配对二维码是模组自己画的（`ui/qr.mjs`，不引第三方库，因为模组目录要能通过内容摘要校验）。1.4.0 内部版本里
这份生成器把格式信息的位序写反、第二份副本又写成了转置，码字本身与参考实现一致但格式信息非法，所有解码器
都会拒识——现象就是手机怎么扫都配不上。1.4.1 修正了位序与两处摆放位置，并在开发仓库的冒烟测试里加了
v2 码的 sha256 黄金样本，防止再退回去。

### v1.5.0 — 整页改名「JES」，手机端能改电脑的配置

两件事：

1. **改名**。设置分区、首页整页与相关命令原来叫「SMTC 设置」「SMTC 设置 · 手机遥控」，
   现在统一叫 **JES**（模组名 Just Enough Setting 的缩写）。界面内容不变，只是入口名字短了。
2. **手机能改 SMTC 配置**。手机端的「SMTC 设置」页现在真的在改电脑：读 `GET /api/settings`
   拿到当前编排与选项，改完点「应用」再 `POST` 回电脑端，由宿主的设置层校验落盘，然后回推一份
   归一化后的配置——所以手机上看到的永远是电脑端的真值（包括被夹到区间的手动延迟）。
   能改的东西：三个开关（启用/发送封面/自定义标签页标题）、歌词延迟模式与 ±3 秒滑杆、
   五个目标各自的片段顺序与增删，以及连接符/自定义文本/进度模板里的文字。

配套的协议变化：

- `/api/settings`（GET/POST）只在带 token 时可用；补丁只提交改动过的部分，空补丁返回 400。
- 撤销设备时服务端先发一帧 `{"kind":"revoked","reason":"revoked-by-host"}` 再断开；手机据此
  清掉本地配对回配对页，而不是无限重连一个永远 401 的服务。没带有效 token 的连接同样会收到
  `{"kind":"revoked","reason":"unauthorized"}`。
- 新增 `POST /api/unpair`：手机在设置里删掉这台电脑时，顺手把自己从电脑的设备表里删掉。
- 设备记录多了 `ip`（只用于面板显示「哪台设备」，不参与鉴权）；设备表上限 8 台，满了先淘汰
  最久没联系的那条。

相对 1.4.1 改动的文件：`mod.json`、`client.mjs`、`index.cjs`、`lib/config.mjs`、`lib/i18n.mjs`、
`lib/remote-bridge.mjs`、`remote/pairing.cjs`、`remote/server.cjs`、`ui/remote-section.mjs`。
`preview.png`、`steam/` 与其余界面文件未变。

### v1.6.0 — 手机端的三行也归这套编排管

这一版把「片段编排」扩到**手机自己的通知**上。以前手机 App 的通知栏/锁屏只能照抄歌名、歌手、专辑；
现在它和系统媒体一样，由同一套片段列表决定：

- 新增三个目标 `phoneTitle` / `phoneArtist` / `phoneAlbum`（面板里是「手机端（SMTC）」那一块），
  可用片段与电脑端完全相同：歌名、歌手、专辑、歌词、翻译、逐词歌词、播放时长、自定义文本、连接符。
- 渲染**仍然在电脑端**做：这三行随 `state` / `position` 下发（`phone: {title, artist, album}`），
  手机只负责显示。片段引擎只有一份实现，所以面板里的预览、系统媒体上的三行、手机上看到的三行
  出自同一条规则——不会有「手机端另写一套拼装逻辑，慢慢和电脑端走偏」的事。
- `position` 进度包现在也带 `phone`：歌词 / 逐词 / 播放时长这类片段靠它按秒刷新。
- 新增两个开关：`phoneEnabled`（关掉则手机用歌曲原本的三行）、`phoneArtwork`（手机通知是否显示封面）。
- 预设只描述电脑端：应用预设不会把手机端三行的编排重置掉。

顺带修一个切歌的时序问题：切歌那一刻宿主还没解析出新歌时长，`state` 里的 `duration` 是 0；
手机把这个 0 存下来之后要等下一次全量 `state` 才恢复，表现为「点上一首/下一首后播放时长卡在 00:00，
点一下播放/暂停又好」。现在进度包里也带 `duration`，手机端再把 `duration <= 0` 当成「这次没说」，
同一首歌保留旧值、换歌才清零。

相对 1.5.0 改动的文件：`mod.json`、`client.mjs`、`lib/compose.mjs`、`lib/config.mjs`、
`lib/controller.mjs`、`lib/i18n.mjs`、`lib/remote-bridge.mjs`、`ui/panel.mjs`。
`preview.png` 换成 1.6.0 徽标（版式与截图未动），`remote/` 与 `steam/` 未变。

### v1.6.1 — 手机能看播放列表，歌词带译文

这一版是给手机端补的两件事，协议都向前兼容（旧手机连新版只是看不到新东西）：

- 新增 `remote.queue` 推送：手机发 `{type:"queue"}` 要队列，电脑端读 `folium.playback.getQueue()`
  后回一条 `kind=queue`（`items[{i,t,a,r}]`、`length`、`currentIndex`、`queueKind`、`version`，
  最多 500 条）。队列变了（`playback.queueChanged`）或换歌时自动重推，手机不用轮询。
- 新增 `playItem` 命令：点播放列表里的一行 → `playQueueItem(index, ref)`。带上 `ref` 是为了让宿主
  先核对那个位置上还是不是这首歌，队列刚被别处改过就什么都不做，免得点 A 播成 B。
- 歌词行多了 `translation` 字段（复用 `compose.mjs` 的 `lineTranslation`，与 SMTC 的「翻译」片段
  同一份来源）。手机上的「显示翻译」开关只是显示/隐藏，不用再向电脑要一次。

顺带修一个一直存在的写法问题：事件订阅写成 `unsubs.push(...).filter(Boolean)`，而 `push` 返回的是
新长度（number），`.filter` 必抛 `TypeError`，于是每次启动都会记一条「could not subscribe to events」，
看着像订阅没成功。改成先 `filter` 再 `push(...offs)`。

相对 1.6.0 改动的文件：`mod.json`、`lib/config.mjs`、`lib/remote-bridge.mjs`、`index.cjs`、
`remote/server.cjs`。`preview.png`、`client.mjs`、`ui/`、`steam/` 未变。

### v1.6.2 — 可以配对多台设备，也能逐台移除

之前配对码是「用一次就清空」，所以配完第一台手机之后，面板上的码变成一片「—— —— ——」，
第二台设备再扫旧码必然失败——看起来就是「配过一次就不给配了」。这一版把配对改成：

- **配完自动换一张新码**（`remote/pairing.cjs`）：一张码仍然只能用一次，用过的立刻作废，
  但面板上始终有一张能给下一台设备扫的码。手机、平板、备用机可以连着配。
- **面板上多了「添加配对设备」按钮**（首页整页的配对码下面、设置面板的设备区块里各一个）：
  点一下要一张新码。设置面板那个会顺带把用户送到首页整页——二维码和地址在那边。
- **「刷新配对码」改名并挪到用户视角**：不叫「刷新」，叫「添加配对设备」，因为它就是干这个的。
- **修掉「撤销按钮根本不在界面上」**：`createButton()` 返回的是 `<button>` 元素本身，不是
  `{ root }`，而遥控区一直写的是 `revokeButton.root` / `copyButton.root` / `refreshButton.root` /
  `setPortButton.root`——`append(undefined)` 不报错，于是「移除 / 复制地址 / 刷新配对码 / 设置端口」
  四个按钮从来没进过 DOM。这才是「电脑端删不掉已配对设备」的真正原因。
- **设备列表重写**（新文件 `ui/devices.mjs`，整页与设置面板共用）：
  之前每次 1.5 秒轮询都 `replaceChildren`，两步确认按钮在第二次点击前就被换成新节点，
  「移除 → 确认移除」也点不完。现在行按 `tokenHash` 复用，只改文本；移除后立刻收行，
  不等下一轮轮询。
- 设备行现在带**在线 / 离线**标记（`status.devices[].online`，由服务器按活跃 WS 连接算出），
  「最后活跃」改成相对时间（刚刚 / 3 分钟前 / 3 天前）。
- 设置面板第一屏也能看到并移除设备（长面板里不用为了删一台手机去找整页）。
- 刚配上的设备会在面板上弹一句「「Pixel 7」已配对」，不用盯着列表才发现多了一行。
- 换码接口（`remote.regenerate`）回完整 status：只回 `pairing.info()` 时设备表没有 `online`
  字段，刚连上的那台会闪一下「离线」。

相对 1.6.1 改动的文件：`mod.json`、`lib/config.mjs`（版本 + `HOME_TAB_ID`）、`lib/i18n.mjs`、
`index.cjs`、`remote/pairing.cjs`、`remote/server.cjs`、`ui/panel.mjs`、`ui/remote-section.mjs`，
新增 `ui/devices.mjs`。`preview.png`、`client.mjs`、`lib/remote-bridge.mjs`、`steam/` 未变。

### v1.6.3 — 手机能开关电脑端窗口的穿透与置顶

手机 App 的播放控制条最右边多了「穿透」，点开之后旁边滑出「置顶」。这一版把这套东西接上：

- **命令**：手机发 `{type:"window", clickThrough?, alwaysOnTop?}`，经 `remote.command` 到渲染侧执行。
- **状态**：渲染侧回一条 `kind=window {available, clickThrough, alwaysOnTop}`，服务器单独存一份，
  新连接进来先补一条（`server.cjs` 的 `windowSnapshot`）。
- **必须走宿主的桥**：`lib/remote-bridge.mjs` 用 `window.electron`（preload 用 contextBridge 暴露的）
  调 `setMainWindowClickThroughEnabled` / `setMainWindowAlwaysOnTop`，而不是自己 `require('electron')`
  去动 `BrowserWindow`。宿主自己维护这两个开关的状态——托盘菜单的勾选、鼠标穿透时的边缘解锁热区、
  壁纸模式下拒绝穿透、Wayland 下置顶不可用。绕过它直接改窗口，宿主那边会一直显示「没穿透」，
  解锁热区监视器也不会启动，用户就再也点不回自己的窗口（只能重启 Folia）。
- **只认真值**：执行完再读一次实际状态广播回去。壁纸模式拒绝穿透、Wayland 忽略置顶时，
  手机上的按钮会自己弹回去，而不是亮着一个其实没生效的开关。
- **跟得上别处**：订阅宿主的 `onMainWindowClickThroughChanged`（托盘也能改），另外每 3 秒读一次
  （置顶没有变更事件），手机上的按钮不会和电脑对不上。
- 桥不在（老宿主、浏览器里跑的 Folia）时回 `available:false`，手机端据此不渲染这两个按钮。

相对 1.6.2 改动的文件：`mod.json`（版本 + 描述）、`lib/config.mjs`（`MOD_VERSION`）、
`lib/remote-bridge.mjs`、`index.cjs`（`remote.window` 的 rpc）、`remote/server.cjs`（窗口快照）。
另外 `dev/folium/mod-checks/just-enough-setting.window.mjs` 是这一版的检查（8 项，见开发仓库）。

### v1.6.4 — 开关记住、端口即时生效、能被手机自动发现

这一版修掉的是「每次都要重来一遍」的那些事，另外给整页加了目录。

- **遥控开关持久化**：总开关写进本机配置（`api.storage` 的 `remote.enabled.v1`），重启 Folia 直接按上次的状态
  继续监听。`api.storage` 只有异步 `get`，所以 `Pairing` 多了一个 `ready` Promise：主进程等它完成才知道
  「上次是开着的」，所有读开关 / 设备表的 rpc 也先等它，面板不会先闪一下「关着、零台设备」。
  渲染侧的采集桥另有兜底——挂好监听后主动问一次 `remote.status`，因为自动启动时那条 `remote.active`
  通知往往比渲染进程的监听还早。
- **改端口真的生效**：以前 `remote.setPort` 只 `stop()` 不 `start()`，界面上的开关还亮着、实际已经没有监听
  （手机直接连不上）。现在按新端口原地重启，失败把错误回给面板。
- **端口输入框不再被轮询吃掉**：整页在宿主的 Shadow DOM 里，`document.activeElement` 拿到的是宿主元素而不是
  input，于是 1.5 秒一次的轮询每次都判定「没在输入」，刚敲一个字就被 `setValue` 改回去。改用
  `getRootNode().activeElement`，并且用户改过（dirty）就不覆盖，失焦后回到真值。
- **局域网自动发现**（`remote/discovery.cjs`，新文件）：服务起来后额外监一个 UDP 47823，收到手机发来的
  `{"folia":"remote.discover"}` 就回一条 announce（主机名、地址、端口、模组版本、已配对台数）。
  只回给发信人、不做主动广播；announce 里没有任何 token 或配对码——发现只解决「在哪儿」，配对仍要码。
  绑定失败（端口被占、防火墙拦了）只记日志并如实显示在面板上，不影响 HTTP 服务。
  多网卡时按请求方网段挑地址，免得回了虚拟网卡的地址让手机连不上。
- **整页分类栏**（`ui/category-bar.mjs`，新文件）：顶部一条吸顶导航（遥控 / 选项 / 编排 / Steam / 其他），
  点一下滚到那一组，滚动时按各区块的真实位置换高亮。刻意不做「只显示选中的那一组」——设置页藏起来的开关
  会让人以为设置丢了。

相对 1.6.3 改动的文件：`mod.json`、`lib/config.mjs`、`lib/i18n.mjs`、`index.cjs`、
`remote/pairing.cjs`、`remote/server.cjs`、`ui/panel.mjs`、`ui/remote-section.mjs`；
新增 `remote/discovery.cjs`、`ui/category-bar.mjs`。
`client.mjs` 也改了一处（启动后主动拉一次 `remote.status`），`lib/remote-bridge.mjs`、`steam/`、
`preview.png` 未变。

## 许可证

本仓库与全部版本目录均为 **AGPL-3.0**（[`LICENSE`](LICENSE) 是 FSF 的原文，未作改动）。

Steam 连接器里捆了第三方代码，各自的许可证**没有**被 AGPL 覆盖：

- `v1.3.1/steam/THIRD-PARTY-NOTICES.md` 汇总了 `steam/vendor.cjs` 里 43 个包的许可证原文、每个包的
  版权行与「产物中的版本」；清单是从产物的模块路径注释与 `.steam-bundle` 的 lock 里对着提取的，不是手抄。
- `v1.2.4/steam/THIRD-PARTY-NOTICES.md` 是当时那版（41 行）的原文，保留不动。
- `v1.2.4/steam/deps/lzma/LICENSE` 是 lzma 的 MIT 原文（它单独成目录，许可证跟着走）。
- 上架表单要求「包含第三方库时把它们的许可证文件放在模组目录里」，这两份就是为此准备的。

`v1.2.3/` 及更早的归档目录里没有 `LICENSE` 文件——它们是当时原样的快照，加进去就不再是「原样」了；
仓库根的 `LICENSE` 覆盖这些目录里的代码。

## 图标与市场介绍图

- `assets/icon.png`（1024×1024，圆角透明）与 `assets/icon.svg`（矢量原件，任意尺寸重出都清晰）。
- `v1.4.1/preview.png`、`v1.5.0/preview.png`、`v1.6.0/preview.png`：当前这版市场卡片图，1280×720，548 KB。`mod.json` 里的 `preview` 指向它；宿主只校验
  路径与扩展名，推荐尺寸与 1 MB 上限来自 folium-compound 的提交要求。
- `v1.3.1/preview.png`：上一版（543 KB），同一套版式，徽标与说明文字还是 1.3.1 的。
- `v1.2.4/preview.png`：更早一代（175 KB），用面板 DOM 拼的，界面对不上真机，已被替换。

1.3.x 起这张图里的界面像素**全部取自真机截图**：右侧是设置面板「系统媒体（SMTC）」那一节的真实渲染，
左下是系统媒体卡片与 Steam 好友行，脚本只做裁切、放大与排版（`dev/folium/preview/preview-card.py`）。
1.4.1 只换了徽标与那段说明文字（加了手机遥控一句），版式与截图未动——遥控页的真机截图还没拍。
1.2.4 那张是把面板 DOM 塞进假窗口拼的，所以看起来像界面但控件状态与真机不符。

## 从 Folium 1 到 Folium 2 的改名对照

| 旧名字（Folium 1） | 新名字（Folium 2） | 落在 |
| --- | --- | --- |
| 权限 `ui.stage` | `stageLayers` | `mod.json` |
| `api.storage.data` | `api.storage` | `index.cjs` |
| `api.lifecycle.onDeactivate` | `api.onDispose` | `index.cjs` |
| `settingsSections.register(…).params` | `.settings` | `client.mjs` |
| `params.subscribe` | `settings.onChange` | `lib/controller.mjs` |
| `ctx.subscribe` | `ctx.onChange` | `lib/clock.mjs` |
| `ctx.currentTime` | `ctx.lyricTime` | `lib/clock.mjs` |

兼容性要说清楚：Folium 1.9 的宿主里已经有 `stageLayers`，同时保留了一层旧名字兼容（把 `ui.stage` 读成
`stageLayers`，并给一条弃用警告）。所以在这一代宿主上，1.2.3 能跑但会警告，1.2.4 零警告。**Folium 2 起那层
兼容被删除**，`ui.stage` 会变成「unknown or unsupported permission」，1.1.x / 1.2.2 / 1.2.3 会被清单校验直接
拒掉；那时能用的只有 1.2.4（并把它的 `folium` 改成 `2`）。

## 安装

1. 选一个版本目录，把**目录里的内容**（`mod.json` 及其同级文件与子目录）整个复制到
   `%APPDATA%\Folia\mods\Just-Enough-Setting\`。目录名可以随意，宿主按 `mod.json` 的 `id` 识别模组。
2. 重启 Folia。首次启用会显示内容摘要并要求你确认信任这个模组。
3. 在模组面板里打开「JES」分区调片段编排；手机遥控在同一个「JES」整页里开。

同一个 `id` 只能装一份，装新版本前先把旧目录移走或改名。Steam 相关设置需要 `filesystem.data` 权限，若清单
里声明了但宿主没给，模组会退回「这次会话内有效」的凭据。手机遥控的控制按钮需要 `playback.control` 权限：
没有它时服务照常起来、状态照常推送，但发下去的播放/切歌/拖动会被宿主忽略。

## 关于 steam/vendor.cjs

`vendor.cjs` 是把 Steam 连接器连同依赖（`steam-user` 的 54 个包、3989 个文件、45 MB）打成的单文件，约 8 MB。
之所以必须打包：宿主给模组目录算内容摘要时有硬上限（2000 个文件 / 64 MB），超了会抛
`mod-content-unverifiable`，模组永远无法启用。

它是构建产物，1.3.1 起由仓库根的 `.steam-bundle/` 生成（依赖版本由 `package-lock.json` 钉死，
Node v22.22.2 / esbuild 0.28.2）。要重建：

```bash
cd .steam-bundle && npm ci
cd .. && node .steam-bundle/build.mjs      # 缺省指向 v1.3.1/
```

产物落在模组的 `steam/vendor.cjs`，与仓库里那份逐字节一致（`sha256 bfee3320…`）。脚本还会把
`@doctormckay/steam-crypto` 的 `system.pem` 复制过来并整包复制 `deps/lzma`——这两样都必须跟着产物走。

注意产物里有**一处路径依赖**：esbuild 给入口文件的模块注释写的是相对构建目录的路径
（`// ../../v1.3.1/steam/connector.mjs`）。所以对着 `v1.3.0/` 构建出来的文件除了这一行之外与 1.3.1 的
完全相同（字节数也一样），比对时以「默认目录构建」的结果为准。

还要带走 `steam/deps/lzma`：`steam-user` 用 `requireWithFallback('lzma-native', 'lzma')` 把包名当参数传进去，
打包器看不见这句 require，只能让它在运行时从磁盘解析。目录名刻意不叫 `node_modules`——那样上架时会被整层剔除。

## 凭据

仓库里**没有任何**账号密码或刷新令牌。登录用的凭据只在运行时写进宿主的模组存储（`api.storage`），落在 Folia 的
应用数据目录里，不进模组目录、也不进本仓库。`mod.json` 的片段设置同样只存布局，不含凭据。

## 说明

- `v1.4.1/`、`v1.5.0/`、`v1.6.0/` 同样没有 `README.md`，理由同上：模组目录里那份是 Folia 自己的《模组包规范》，不属于本模组。

- `v1.2.3/` 里的 `steam/node_modules/lzma` 是运行时依赖，不是误提交的依赖树。`v1.2.4/` 起改放
  `steam/deps/lzma`：folium-compound 的导入脚本会跳过任何一层叫 `node_modules` 的目录
  （`tools/ci/lib/source.mjs` 的 `isExcludedFromImport`），照原样提交的话签名包里会缺这个包，
  `require` 产物直接 `MODULE_NOT_FOUND`。
- `v1.2.4` 这个标签在提交到模组市场之前移动过三次：第一次补 `preview.png` 与清单里的 `preview`，
  第二次换 lzma 的目录布局，第三次补 `LICENSE` 与 `steam/THIRD-PARTY-NOTICES.md`。三次都发生在任何审查
  之前；相对第一次打标签时的内容，功能代码（`client.mjs`、`index.cjs`、`lib/`、`ui/`、`steam/connector.mjs`）
  一行未改，变动只有 `mod.json` 的 `preview` 字段、`vendor.cjs` 里 lzma 的 require 路径和新增的许可证文件。
