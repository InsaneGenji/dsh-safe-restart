# dsh-safe-restart

给 **DeepSeek Harness 桌面端**托盘菜单加一项「**重启 DeepSeek Harness**」。

![托盘菜单里的「重启 DeepSeek Harness」](https://raw.githubusercontent.com/InsaneGenji/dsh-safe-restart/master/assets/tray-menu.png)

> **0.3.0 起完全无感**：没有设置页、没有按钮。插件在启动时自己维护补丁——该打就打，被占用就排队，你下次正常退出 DSH 时自动换上并重新拉起。装好以后不用管它。
>
> 之前几版走过的弯路记在这里，免得以后再踩：
> - 0.2.0 前：补丁只写进 `resources/app/lib/main.js`，而 Electron 里 **`app.asar` 优先于同名目录**。宿主从 asar 启动时补丁打在了永远不被加载的文件上，托盘没按钮，面板却显示「已生效」。
> - 0.2.0：给了个「安装替换件」按钮——死循环，换归档必须等 DSH 退出，而 DSH 一退出设置页就没了，按钮永远点不到。
> - 0.3.0：按钮全删，改全自动。


- 有正在运行的任务时 → 先弹一个 Electron 原生确认框，**标题和按钮都写「重启」**，并沿用官方那句「当前正在运行的任务将会中断」。
- 没有任务在跑 → 直接重启，不弹框。
- 判断条件与官方托盘的「退出 DeepSeek Harness」**完全同源**：`backend.host.inspectQuit()` + `resolveDesktopQuitPrompt()`，所以「什么算有任务」永远跟退出那套一致。

为什么要有它：桌面端自带的托盘只有「打开应用 / 退出」。改完插件、改完配置想让改动生效，只能整个退出再手动打开，很容易丢掉没保存的会话。有了这一项就是一次点击。

## 为什么它要改 `main.js`

DSH 插件跑在独立的 Node 子进程里（`lib/main.js` 里 `spawn(this.node, ...)`），`require('electron')` 拿不到 `Tray` / `dialog`。托盘菜单项和原生确认框只能由**主进程**提供入口，所以本插件对客户端的 `lib/main.js`（asar 内或解包目录）做了两处精确注入：

1. `DesktopTray.relabel()` 的菜单模板里，在 separator 之后插入「重启」项；
2. `main()` 里构造 `new DesktopTray({...})` 时多传一个 `restart` 回调，回调内部先按官方逻辑判断要不要确认，再 `app.relaunch()` + `quitWithoutConfirmation()`。

注入只做字符串精确替换，**幂等**：已经打过就什么都不做；结构对不上（换了 DSH 大版本）就一个字节都不改，只在日志里记一条。

两套托盘实现都认：0.2.x 是 `menu 模板 + new DesktopTray(options)`，0.3.x 是 `DesktopTray.relabel()` 里自己 `buildFromTemplate`（回调是 `this.options.restart`，构造里还没有 `locale`）。0.3.x 上会同时补上 `locale` 与 `restart`。

## 安装

从插件市场装，或者：

```bash
dsh plugin --profile desktop add dsh-safe-restart
```

装完**重启一次 DSH**（托盘「退出」再打开，或者用别的办法重启）。补丁是在宿主插件启动时写进 `main.js` 的，主进程代码已经在内存里，所以这一次必须手动重启；之后再点托盘「重启」就能用了。

## 没有设置页

0.3.0 起不注册任何 UI。唯一的对外入口是一个只读接口，排查问题时手动看：

```
GET http://127.0.0.1:<port>/safe-restart/state
```

返回实际加载的那份、补丁状态、是否有排队中的替换、备份位置等。日志在 `%LOCALAPPDATA%\dsh-safe-restart\safe-restart.log`。

## 客户端升级会怎样

桌面端升级会把 `app.asar` 整个换掉（有时还会顺手删掉 `resources/app`），补丁随之消失。本插件**每次启动都会检查**：只要发现实际加载的那份是干净的官方结构，就自动重打一次——归档可写就当场打，被锁住就自动排队，你下次退出 DSH 时完成替换。

如果新版 `main.js` 结构变了（锚点对不上），插件会跳过、只记日志，不会把客户端改坏。

## 安全兜底

- 写盘前先把原文件备份成 `main.js.bak-dsh-safe-restart` / `app.asar.bak-dsh-safe-restart`；
- 新内容用当前 Node 跑一次 `--check`，语法过了才写；生成的 asar 会做整档校验（每个文件都落在文件范围内）才替换；
- 任何一步失败都会保持原文件不动。

## 平台

目前只支持 **Windows 桌面端**（托盘菜单在 `process.platform === "win32"` 分支里）。macOS / Linux 上插件能装，但不会打补丁。

## 打包态（app.asar）

官方客户端就是打包态，`resources/app.asar` 里那份 `lib/main.js` 才是真正被执行的。本插件直接从 asar 里读出 `lib/main.js`、打补丁、再写回：

- **归档能写**（DSH 没在跑）→ 原地替换，先备份成 `app.asar.bak-dsh-safe-restart`。
- **归档被占用**（运行中的 DSH 会锁住它）→ 备好补丁归档，并**自动排一个等待进程**；它不挂在 DSH 的进程树上（用 WMI 创建，父进程是 `WmiPrvSE.exe`），所以 DSH 退出不会把它一起杀掉。DSH 一退出，它就备份、换上、重新拉起 DSH。

所以用法只有一条：**装好，正常用**。补丁该打的时候自己打，需要你退出 DSH 时它已经在后台排好队，退出后自动替换并重新拉起。不用点任何按钮。

写回是**追加式**：新内容放在归档末尾、只改它自己的 offset，其余文件原封不动（21414 个打包文件全量 SHA256 比对，除 `lib/main.js` 外零差异），一次约 0.2 秒。

## 许可

MIT

## 核验补丁接线

```bash
node scripts/verify-main.mjs            # 自动在常见安装位置找 main.js
node scripts/verify-main.mjs <main.js>  # 或显式指定
```

只读脚本，核对三项容易「看着 patched 其实接错」的地方：托盘菜单项确实排在「退出」前面、`DesktopTray` 构造实参里确实传了 `restart`、`safeRestart` 引用的 `resolveDesktopQuitPrompt` / `quitting` / `backend` / `app.relaunch` 都在。

## 停用前先撤销

托盘那一项是 main.js 里的代码，插件只负责「谁来回调」。停用或卸载本插件之前，最好先让插件把补丁撤掉（手动把 `app.asar.bak-dsh-safe-restart` 换回 `app.asar` 即可，那是打补丁前的原件），否则托盘里会留一个点了没反应的「重启」项（插件不在了，没人接管那次点击）。
