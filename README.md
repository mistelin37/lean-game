# L∃∀N GAME

在浏览器中编写 Lean 证明的本地网页游戏。  
页面名称为 `L∃∀N GAME`；控制台/启动器名称为 `LEAN GAME`。

## 功能概览

- 提供带题目的 Lean 证明关卡，在网页中编写证明体。
- 左侧是 Tactic / 范式卡片，点击卡片可插入对应 Lean 代码。
- 右侧显示当前背包（局部假设）和当前目标。
- 通过本机 Lean Language Server 实时检查证明、收集目标和诊断信息。
- 支持自定义关卡的新建、修改、删除和 Lean 语法检查。
- 设置页支持选择 Lean 环境目录、下载目录，并分别安装 Lean 内核和 Mathlib。
- 提供 Windows 启动器 `bin/LEAN GAME.exe`，也可使用 `bin/start_game.bat` 启动。
- 提供现代 Windows 文件夹选择窗口，支持高 DPI 显示。

## 目录结构

```text
Lean Game v0.1/
├─ src/                      源码与运行时脚本
│  ├─ server.js              本地 HTTP 服务器与后台协调
│  ├─ index.html             整个网页前端
│  ├─ leangame_bridge.ps1    Lean LSP 桥接脚本
│  ├─ download_worker.js     Node 下载子进程
│  ├─ pick_folder.ps1        启动现代文件夹选择器
│  ├─ modern_folder_picker.cs 现代文件夹选择器源码
│  └─ launcher.cs            WinForms 启动器源码
├─ bin/                      编译产物与启动入口
│  ├─ LEAN GAME.exe          签名启动器
│  ├─ start_game.bat         备用启动脚本
│  └─ modern_folder_picker.dll 预编译文件夹选择器
├─ data/                     持久化配置与用户数据
│  ├─ lean_settings.json     Lean 目录和下载目录
│  └─ custom_levels.json     自定义关卡数据
├─ logs/                     桥接日志和 Lean 临时文档
├─ lean/                     默认 Lean / Mathlib 下载目录
└─ README.md                 项目说明
```

## 启动与停止

### 启动

推荐双击：

```text
bin/LEAN GAME.exe
```

也可以运行：

```text
bin/start_game.bat
```

服务器会：

1. 从 `8080` 开始寻找空闲端口；
2. 启动本地 HTTP 服务；
3. 启动 Lean LSP 桥接；
4. 显示本机访问地址，用户用浏览器打开。

启动器不会自动打开浏览器，只显示地址并提供复制按钮。

### 停止

- 页面打开期间维持 `/presence` SSE 长连接；
- 浏览器页面关闭后约 8 秒，服务器退出；
- 服务器退出时会关闭 Lean 桥接及 Lean 服务进程；
- 如果从来没有页面连接，服务器会在约 10 分钟后退出；
- 也可以点击页面上的「退出」，先请求 `/shutdown`，再关闭窗口。

## 页面与交互

### 封面

- 开始游戏
- Lean 连接设置
- 退出

### 题目列表

- 纵向列出内置关卡和自定义关卡；
- 底部有 `+` 按钮创建自定义关卡；
- 自定义关卡提供修改和删除操作；
- 创建或修改时会调用 Lean 做命题语法检查；
- 只有语法/解析错误会阻止保存，普通类型错误不会阻止保存；
- 保存后的数据写入 `data/custom_levels.json`。

### 做题页

- 顶部显示题目名称、Lean 连接状态和日志按钮；
- 左侧是 Tactic / 范式卡片；
- 中间是证明编辑器，定理头固定，证明体可编辑；
- 右侧上方是背包，下方是当前目标；
- 编辑后防抖提交 Lean 检查；
- 当前目标没有时显示 `no goals`，真实 Lean 错误显示在诊断区。

## 实现原理

### 1. 浏览器与本地服务器的通信

`src/index.html` 不直接启动 Lean，而是通过本机 HTTP 接口与 `src/server.js` 通信：

```text
浏览器页面
   ↓ fetch / HTTP
server.js
   ↓ 任务队列 / 长轮询
leangame_bridge.ps1
   ↓ JSON-RPC over stdin/stdout
lean --server
```

服务器默认只监听：

```text
127.0.0.1
```

### 2. Lean LSP 桥接

桥接脚本 `leangame_bridge.ps1` 负责：

- 启动 Lean 的 Language Server；
- 使用 LSP JSON-RPC 的 `Content-Length` 消息格式；
- 打开一个临时 Lean 文档；
- 每次提交代码时发送 `textDocument/didChange`；
- 等待 `textDocument/waitForDiagnostics`；
- 通过文件缓冲区判断是否已证明；
- 使用 `$/lean/plainGoal` 查询当前光标行和文档末尾的目标；
- 把诊断、目标和耗时返回给服务器。

没有维护多个 Lean 进程，而是复用一个长期运行的 Lean 语言服务器进程。

### 3. Lean / Mathlib 环境选择

设置页保存到 `data/lean_settings.json`：

```json
{
  "leanDir": "...",
  "downloadDir": "..."
}
```

服务器会检查所选目录：

- 找到独立 `lean.exe`：使用独立 Lean 环境；
- 找到 `lakefile.lean` 或 `lakefile.toml`：识别为 Mathlib / Lake 项目；
- 允许选择 Mathlib 上层的 Lean 根目录，例如：
  ```text
  D:\software\lean
  ```
  服务器会继续查找其下的 `mathlib4`；
- 找到运行时可执行文件后再启动桥接；
- 没有可用的 Lean/Mathlib 环境时不启动桥接。

环境检测由设置页的「重新检测」按钮触发，不再依赖页面定时自动检查。

### 4. 下载安装

下载目录是 `downloadDir`，默认是项目下的：

```text
lean/
```

下载功能分为两个独立入口：

- **Lean 内核**：下载官方 `lean-4.36.0-rc1-windows.zip`；
- **Mathlib**：下载 Mathlib 源码项目。

两者的下载状态分别保存在：

```js
leanDownload
mathlibDownload
```

每一轮下载通过独立子进程运行 `download_worker.js`：

- 跟随 HTTP 重定向；
- 流式写入 zip；
- 向服务器报告下载进度；
- 取消时由服务器终止当前下载/解压子进程；
- 使用 `node --use-system-ca` 解决本机 https 证书链问题。

取消下载时会：

- 增加下载代次编号；
- 杀死当前下载/解压子进程；
- 使旧异步任务的状态写入失效；
- 避免取消后旧流程把状态改回“正在解压”。

### 5. 验证任务队列

验证接口主要分为四步：

```text
POST /verify-queue
  ↓ 服务器创建任务
GET /queue-next?proto=lsp3
  ↓ 桥接长轮询领取任务
POST /verify-push
  ↓ 桥接回传结果
GET /verify-result
  ↓ 页面轮询获取结果
```

任务队列使用 `Map` 保存任务状态：

```js
{
  code,
  result,
  claimed,
  claimedAt,
  started
}
```

桥接异常退出时，已经领取但尚未回传的任务会被重新入队。

### 6. 自定义关卡语法检查

自定义关卡提交时会构造：

```lean
theorem proof_target : <目标命题> := by
  sorry
```

Lean 检查后：

- 真正的语法/解析错误会阻止保存；
- 类型错误不会阻止保存，因为自定义命题允许用户继续编辑；
- 检查通过后写入 `data/custom_levels.json`。

## API 概览

```text
GET  /health
GET  /bridge-status
POST /shutdown

GET  /lean-settings
POST /lean-settings
POST /lean-recheck
POST /pick-path

POST /lean-download
GET  /lean-download-status
POST /lean-download-cancel

POST /mathlib-download
GET  /mathlib-download-status

GET  /custom-levels
POST /custom-levels
POST /custom-levels/delete

POST /verify-queue
GET  /verify-result
GET  /queue-next?proto=lsp3
POST /verify-push
```

## 文件说明

| 文件 | 作用 |
|---|---|
| `src/server.js` | HTTP 服务器、任务队列、设置、下载、桥接监督 |
| `src/index.html` | 页面 UI、编辑器、卡片、背包、设置页 |
| `src/leangame_bridge.ps1` | Lean LSP 客户端桥接 |
| `src/download_worker.js` | 下载进度和流式文件写入 |
| `src/pick_folder.ps1` | 以 PowerShell 启动现代文件夹对话框 |
| `src/modern_folder_picker.cs` | `IFileOpenDialog` 文件夹选择器 |
| `bin/modern_folder_picker.dll` | 预编译文件夹选择器，减少启动延迟 |
| `src/launcher.cs` | WinForms 启动器源码 |
| `bin/LEAN GAME.exe` | 带签名的 Windows 启动器 |
| `data/lean_settings.json` | Lean 目录和下载目录 |
| `data/custom_levels.json` | 自定义关卡 |
| `logs/` | 桥接日志和临时 Lean 文档 |

## 已知限制

- Mathlib 首次加载可能需要较长时间；
- 使用 Mathlib 必须具备其 `.lake` 依赖构建产物。
- 当前内置 tactic 卡片覆盖常用核心语法，复杂写法仍可直接在证明体输入；
- 关闭页面后服务器会等待约 8 秒再退出，给刷新页面预留重连时间。
