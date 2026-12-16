# 变更记录

## 0.3.1 —— 修：Electron 里根本读不到 app.asar

0.3.0 在打包态机器上从没真正打过补丁：宿主的插件进程跑在 Electron 的 `ELECTRON_RUN_AS_NODE` 里，Electron 给 `node:fs` 打了 asar 补丁——文件名以 `.asar` 结尾时会被当成「归档目录」解析，于是 `open`/`stat` 拿到的不是归档本体：

```
node:fs open app.asar  -> ENOENT, not found in D:\...\resources\app.asar
node:fs stat app.asar  -> { isFile: false, size: 0 }
original-fs open       -> ok（原始字节 04000000）
```

结果：启动时读 asar 直接失败，日志里一串 `boot failed: 读 asar 失败 ... ENOENT`，补丁打不上、托盘没「重启」项。

**修法**

- 新增 `lib/raw-fs.js`：用 `createRequire(import.meta.url)('original-fs')` 拿 Electron 内置、未被 asar 拦截的原始 fs；拿不到（纯 Node 测试/独立运行）自动回退 `node:fs`。
- `lib/asar.js` 与 `lib/index.js` 的 fs 全部改走 `raw-fs`，asar 的读、写、校验、备份、改名、暂存、探测可写性都按真实字节走。
- 纯 Node 下行为与之前一致（回退 node:fs），原有目录布局逻辑不受影响。

## 0.3.0 —— 全自动、无 UI

用户已经不需要（也不应该）点任何按钮了。打补丁、排队、退出后替换、撤销，全部由插件在启动时自动完成；设置页整页删掉，浏览器半部只剩一个空 bundle（`dsh.client` 要求必须有，才留的）。

**行为**

- 启动时检查「实际被加载的那份 `lib/main.js`」（asar 在就看 asar）：
  - 已是补丁态 → 什么都不做
  - 可写（宿主没跑）→ 当场打上
  - 被运行中的宿主锁住 → 自动备好补丁归档并排队，用户**下次正常退出 DSH** 时由独立进程换上并重新拉起 DSH，再启动时托盘项就在
- 补丁丢了（客户端更新覆盖 asar）→ 下次启动自动重来，同样无需干预。
- 失败只写日志，绝不影响 DSH 启动。

**修的坑**

- 「撤销补丁」以前在被占用时直接抛错（`ENOENT` / 中文提示），等于运行状态下永远失败；现在改成和打补丁同一套排队机制。
- 排队进程的 pid 会跨会话被复用：以前只认 `process.kill(pid, 0)`，Windows 上 pid 复用会让插件误判「已在排队」而不真正启动，造成假成功。现在额外核对进程名与命令行（`isOurInstaller`）。
- 排队进程的「意图」不一致时会拿错的暂存件去换（撤销反而把补丁换上去）。新增 `intent.json`，复用前先比对意图，不一致就先把旧进程请走。
- `readAsarMain` 的异常补上路径上下文，不再是光秃秃一句 `ENOENT`。
- 排队脚本经 WMI 启动时跑在 Session 0（没有交互桌面），原来的 `Start-Process` 拉 GUI 会被静默吞掉，宿主退出后不会自己回来。现在按 explorer → 一次性计划任务（`/it` 交互式）→ `Start-Process` 三路兜底，并用「退出前 PID 集合之外出现新 PID」判断是否真的拉起来了；仍失败就写日志提示手动打开。

**界面**

- 设置页移除。只留一个只读接口 `GET /safe-restart/state` 供排查用，没有任何按钮。

## 0.2.1 —— 改成一键，去掉那个点不到的按钮

0.2.0 里给了个「安装替换件」按钮，那是个自相矛盾的死循环：换归档必须等 DSH 退出，可 DSH 一退出，设置页（网页）就没了，按钮根本点不到。用户实际要的是「点一下，托盘就有重启按钮」，不该让他自己掐时机。

现在：

- **点一次「一键加托盘重启」就完事**。归档能写就当场写；被运行中的宿主锁住，插件会在 1 秒内把补丁归档备好，并**自动排一个等待进程**。
- 等待进程用 WMI 创建（父进程是 `WmiPrvSE.exe`，不是 DSH），所以**不挂在 DSH 的进程树上**——普通 `spawn` 的子进程会跟着 DSH 一起被杀，那就又回到没人接管的老问题。
- 排好队之后，用户只需要「正常退出 DSH」（托盘「退出」即可）。脚本会等宿主退出 → 等归档解锁 → 备份 → 换上 → 重新拉起 DSH。托盘里就有「重启 DeepSeek Harness」。
- 设置页会实时显示排队状态（等待退出 / 等待解锁 / 正在替换），`install-state.json` 落在 `%LOCALAPPDATA%\dsh-safe-restart\staged\`。
- 重复点击不会叠出一堆等待进程（已有存活实例就复用）。
- 排队脚本随插件走：`scripts\install-asar.ps1`；也能手动跑（`-Resources` / `-Staged` / `-ProcessName` / `-NoRelaunch`）。

## 0.2.0 —— 修「显示已生效但托盘没按钮」

**根因**：Electron 里 `resources/app.asar` **优先于** 同名 `resources/app` 目录。旧版本只往目录里的 `lib/main.js` 打补丁，并且只读那个文件判断状态 —— 宿主实际从 asar 启动时，托盘项根本不存在，面板却一直显示「补丁已生效」。这不是显示错误，是补丁真的打到了永远不被加载的文件上。

修法：

- 新增 `lib/asar.js`：零依赖的 asar 读写（读 header、读单文件、追加式替换、整档校验）。补丁走「追加」——新内容写在归档末尾，只改它自己的 offset，其余 2 万多个文件**一个字节都不动**（实测 21414 个文件全量 SHA256 比对，除 `lib/main.js` 外零差异），22 万文件的归档 0.2 秒出结果。
- 状态判定改成「以实际加载的那份为准」：有 asar 就看 asar（`effective`/`active` 字段），没有 asar 才看目录。面板不再可能对着无效文件打绿勾。
- asar 可写（宿主没跑）时原地替换并先备份 `.bak-dsh-safe-restart`；被运行中的宿主独占锁住时，把打好补丁的归档暂存在 `%LOCALAPPDATA%\dsh-safe-restart\staged\app.asar`，面板出现「安装替换件」按钮，退出 DSH 后一键换上，或双击安装目录的「应用-安装托盘补丁.cmd」。
- `lib/patch.js` 兼容两套托盘实现：0.2.x（menu 模板 + `DesktopTray(options)`）与 0.3.x（`DesktopTray.relabel()` 自己 `buildFromTemplate`，回调是 `this.options.restart`，且构造里没有 `locale`）。0.3.x 上新补丁会同时补上 `locale` 与 `restart` 两项。
- 启动自愈改为先看 asar；语法预检（`node --check`）对 asar 那份同样执行，坏了坚决不写。

## 0.1.3

- 修：客户端升级把 `resources\app` 收回 `app.asar` 之后，插件只会说「main.js 结构与预期不符」——因为 `findAppDir()` 拿不到目录，连 asar 路径都报不出来。新增 `findResourcesDir()`（环境变量 `DSH_DESKTOP_RESOURCES` → 从 `process.execPath` 逐层找 `app.asar` / `app\lib\main.js` / `app.new\lib\main.js` → 常见安装位置），状态里多了 `resources` / `layout`（`unpacked` / `asar` / `missing`）/ `staged` / `stagedPatched`。
- 新增：打包态下点「解包并准备补丁」会跑 `startup\relaunch-host-layout.ps1 -Prepare`（内部走 `host-patch-guard.ps1`），把 `app.asar` 解包成 `resources\app.new` 并把托盘补丁打好；DSH 运行时改不了 asar 的名字，所以真正的切换留给退出后双击「应用-解包并打补丁.cmd」。
- 设置页：打包态显示「打包态：需要解包 / 解包目录已备好」，按钮文案跟着变，并写清切换步骤。
- 启动日志：打包态下 `boot:` 那行直接说明「客户端更新把 resources\app 收回去了」和接下来的动作。

## 0.1.2

- 与 0.1.1 内容一致，仅重发：0.1.1 当时的 tarball 在 registry 上一度 404（传播未完成），重发一个版本把 latest 顶到可下载的包

## 0.1.1

- 修：语法预检改用真正的 node（`process.execPath` 在宿主里指向 Electron 的 exe，`--check` 会失败，导致启动时自动重打直接放弃）。查找顺序：`DSH_SAFE_RESTART_NODE` / `DSH_NODE_BIN` → 自身是 node → 客户端自带 runtime → PATH；都没有就跳过预检并记一条 warn，备份与原子写入照旧。

## 0.1.0 — 2026-11-18

首个版本。

- 桌面端托盘菜单新增「重启 DeepSeek Harness」。
- 有任务在跑时弹 Electron 原生确认框：标题 `重启 DeepSeek Harness?`、按钮 `重启 / 取消`、说明沿用官方的「当前正在运行的任务将会中断」。
- 判断条件复用官方 `backend.host.inspectQuit()` + `resolveDesktopQuitPrompt()`，与托盘「退出」同源。
- 启动时自动检测并重打补丁（应对客户端升级覆盖 `main.js`）。
- 写盘前备份 + `node --check` 语法校验，失败保持原文件不动。
- 设置页「安全重启」：状态、路径、备份、打补丁 / 撤销 / 重新检测、日志。

