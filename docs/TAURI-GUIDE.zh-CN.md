# ExtenDown Tauri Markdown 编辑器接入指南

ExtenDown 使用 Tauri v2、React、TypeScript、Vite 和 CodeMirror，复用 MerMarkd 的源码编辑与阅读组件。源码、并排和预览共享 Markdown 草稿和撤销历史。具体复用范围见 [来源清单](../PROVENANCE.md)。

## 启动与打包

在仓库根目录运行 `npm ci` 安装锁定的前端依赖。`npm run dev` 启动 `http://127.0.0.1:1420/`。浏览器使用文件选择器读取 UTF-8 文档，保存时下载副本。桌面开发命令会自行启动 Vite，运行前先结束占用这个端口的开发服务器。

Windows 需要 Node.js 22.12 或更新版本、Rust stable MSVC、Visual Studio C++ Build Tools 和 WebView2 Runtime。安装 C++ 工具时选择「使用 C++ 的桌面开发」。如果 `cargo` 已在 PATH 中，可略过环境变量这一行。[Tauri 前置条件](https://v2.tauri.app/start/prerequisites/)

```powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
npm run tauri -- info
npm run tauri -- dev
```

```powershell
npm test
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run tauri -- build --no-bundle -- --locked
npm run tauri -- build --bundles nsis -- --locked
```

`vite.config.ts` 与 `src-tauri/tauri.conf.json` 共享开发地址。Vite 使用 `strictPort`，生产应用从 `dist/` 加载内嵌资源。独立可执行程序位于 `src-tauri/target/release/`。Windows 安装器位于该目录下的 `bundle/nsis/`，Windows 专用配置见 `src-tauri/tauri.windows.conf.json`。[Tauri 的 Vite 配置](https://v2.tauri.app/start/frontend/vite/) · [Windows 打包](https://v2.tauri.app/distribute/windows-installer/)

Windows 的 `extendown.exe` 和 NSIS 安装器可直接提供核心编辑器。下载组件后，便携版本可连同同目录的 `extendown-components/` 一起复制。

Windows 当前用户默认安装到 `%LOCALAPPDATA%\extendown\app`。安装向导可更改目标目录，命令行也支持显式的 `/D=` 路径。升级时沿用仍有有效卸载登记的安装目录。卸载时移除该目录对应的安装路径记录。

每轮开发验收后，从 `bundle/nsis/` 运行新版本安装包覆盖更新。向导保留已有组件选择，文件校验通过的组件可以直接继续使用。自动化覆盖更新可在关闭 ExtenDown 后运行 `ExtenDown_<版本>_x64-setup.exe /S /UPDATE`。

## 窗口与文档

顶栏提供文件、查找、专注、导出和设置。左侧侧栏按标题层级显示文档目录，点击标题跳转到对应章节。顶栏左端的按钮可展开或收起目录。底部状态栏的图标切换「源码」「并排」「预览」。Windows 桌面版将窗口操作放在顶栏右端。

点击「工作区 → 打开文件夹」后，工作区默认打开「全部文档」视图。应用会递归读取文件夹中的 .md、.markdown 和 .txt 文件，按相对路径排序并显示。点击任一文件即可在当前窗口打开，右侧菜单继续提供在新窗口打开、重命名、移入回收站和资源管理器定位。工作区最多显示 20,000 个文档，达到上限时会显示提示。

「文件 → 打开文件」或 `Ctrl+O` 使用系统文件选择器打开 `.md`、`.markdown` 或 `.txt`。桌面版支持拖放打开。窗口可通过「文件 → 新建窗口」独立创建，宿主按规范化路径查找现有会话。再次打开已载入的文档时会激活其窗口。

「文件 → 保存」或 `Ctrl+S` 写入当前文档，新文档会打开另存对话框。首次读入时校验 UTF-8，支持 BOM 和 LF、CRLF、CR。混合换行文档打开后可以直接编辑。修改后保存默认采用出现次数最多的换行符，次数相同则采用最先出现的格式。可通过底部「换行格式」为当前文档选择 LF、CRLF、CR 或恢复自动。未修改正文且使用自动时，另存为会保留原始字节。桌面版保存时写回文件，浏览器版下载副本。桌面和浏览器入口的单文档上限为 2 MiB。自动保存的恢复草稿放在应用数据目录下。

Rust 宿主将文档 ID 绑定到发起操作的窗口，保存时检查修订号和原始文件的 SHA-256，并在发布临时文件前复核磁盘状态。如果外部程序已改动原件，界面提供「重新载入」和「另存为」。关闭带修改的窗口时，可选「取消」「丢弃」或「关闭并保留草稿」。「丢弃」会移除该文档的恢复草稿。「设置 → 草稿」提供恢复和移除操作，也可从「文件 → 恢复草稿」打开近期草稿。如果磁盘内容已经改变，恢复的草稿作为待另存的新文档打开。

### `.md` 默认应用

Windows 的 NSIS 安装器通过 `src-tauri/windows/file-associations.nsh` 注册 ExtenDown 的打开命令和可处理的 `.md`、`.markdown` 类型。安装后，从「设置 → 常规 → 选择 .md 默认应用」进入 Windows 默认应用面板，查找 `.md` 并选择 ExtenDown。`.markdown` 可以在同一面板单独配置。双击关联文件后，文件路径由系统传给桌面应用，再转交已有的 ExtenDown 进程或新开的窗口。

## 复用与插件接口

| 入口 | 职责 |
| --- | --- |
| `src/renderer/source-surface.tsx` | CodeMirror、选区、导航、软换行和输入法组合输入 |
| `src/renderer/markdown-preview.tsx` | Markdown 排版阅读、章节定位、受控相对图片 |
| `src/core/preview-projection.ts` | 从快照生成安全 HAST、标题锚点和可用扩展的呈现结果 |
| `src/core/plugins/` | Manifest、主题令牌、扩展注册与注销、主题包加载 |
| `src/demo/document-session.ts` | 前端缓冲区、文档修订和桌面 IPC 装配 |
| `src-tauri/src/document.rs`、`recovery.rs` | 窗口文档会话、文件保存与草稿恢复 |

标题锚点、选区、目录和预览都来自当时的文档草稿。保留同一个 `documentKey` 以维持视图间的撤销历史，并在打开另一份文档时重建编辑器会话。输入法候选期间，保存和切换文档等待组合输入结束。原始 HTML 经现有白名单和清洗流程，公式和高亮由已验证的内置转换器生成。Rust 解析相对图片时会检查文件类型、大小和访问范围。选定工作区内的文档可引用该工作区内的图片，其他文档可引用所在目录及其子目录中的图片。[Tauri 权限](https://v2.tauri.app/security/capabilities/) · [内容安全策略](https://v2.tauri.app/security/csp/)

首次启动直接进入编辑器。预览及并排中可单击正文、标题或表格单元格开始编辑，键盘也可聚焦后按 Enter。普通文字输入实时同步到源码，输入法在候选确认后同步。预览保留段落内的软换行和顶层 Markdown 块之间的额外空行。在正文编辑中按 Enter 从光标处拆段，焦点落在新段落，粗体和斜体随文字一起回写。核心渲染 `$…$` 和 `$$` 数学公式为 MathML，并渲染 Mermaid 围栏图表，包括流程图、时序图、甘特图、思维导图和时间线。图表解析失败时保留代码块。高亮支持 `==文本==`、Bash、CSS、JavaScript、JSON、Python、Rust、SQL、TypeScript 与 XML/HTML。启用官方 HTML 内容渲染插件后，可显示允许的 HTML 区块。

在预览里右键点击表格或公式，或聚焦后按 `Shift+F10`，可打开编辑菜单。右键菜单提供表格结构编辑和定位到对应源码的入口。

Windows 安装向导可勾选额外官方组件，由安装器离线解包。应用启动时会校验已选组件，并从 GitHub 补齐缺失或损坏的资源。之后「设置 → 插件」提供 HTML 内容渲染、HTML 导出、PDF、PNG/JPG、专注视图、额外代码语言和 Midnight 主题的下载、启停和卸载。PNG 和 JPG 共用一套安装资源，可在安装后分别启停。数学公式和 Mermaid 随核心应用提供。

### 官方模块

在 `src/core/plugins/builtin.ts` 声明 `PluginModule`。每个模块的 Manifest 填写 `schemaVersion`、独立 `id`、版本、`hostApi`、`kind`、`entry`、贡献 ID、权限和依赖。当前宿主 API 为 `1.2.0`，兼容 `1.1.0` 和 `1.0.0`。`activate(registry)` 使用 `registry.register(kind, contribution)` 注册贡献。每次注册返回 `Disposable`，插件停用时由注册表释放。激活函数也可以返回清理资源的函数。

1. 把新增模块接入 `src/demo/settings.tsx` 的启用选项。注册表验证 Manifest、依赖和贡献 ID，模块激活后才进入可用功能列表。
2. 在功能宿主消费贡献。语法模块在安全 Markdown 投影后接入渲染，视图模块由编辑器消费，导出器在 `src/core/export/` 读取只读文档快照。新的导出格式同时声明输出文件后缀和保存规则。
3. 在 `tests/core/plugins.test.ts` 覆盖激活、停用和兼容性，在相应功能入口验证贡献生效。文件、窗口和对话框通过固定的 Tauri 命令实现，原生改动随应用编译发布。

为可选组件在 `src/core/plugins/component-catalog.ts` 登记动态入口。Windows 构建将独立资源压缩到 `src-tauri/target/optional-components/available/`，应用内嵌对应的资源清单及 SHA-256。将本次构建生成的所有 `.gz` 文件上传到 ExtendownPlugin 对应应用版本的 Release。Rust 宿主仅下载用户所选组件缺少的资源，校验后写入安装目录。多个组件可复用已校验的共享资源。[组件发布仓库](https://github.com/KLucen/ExtendownPlugin)

插件目录读取 ExtendownPlugin 的 `catalog.json`，并从对应 Release 下载数据型主题和命令插件包。安装与卸载立即更新应用的插件列表。「安装插件文件」可从本地导入同格式的包。[插件目录](https://github.com/KLucen/ExtendownPlugin/blob/main/catalog.json)

### 主题包

主题包是扩展名为 `.edplugin` 的 ZIP。根目录放置 UTF-8 编码的 `manifest.json` 和 `theme.json`，可以附带 `preview.png`。存档最大 512 KiB，两个 JSON 文件各最大 16 KiB。主题可仅声明要覆盖的令牌，其余使用默认值。用户包以 JSON 令牌描述颜色、字体和阅读宽度，权限和依赖均留空。

`manifest.json`

```json
{
  "schemaVersion": 1,
  "id": "org.example.aurora",
  "name": "Aurora",
  "version": "1.0.0",
  "hostApi": "^1.0.0",
  "kind": "theme",
  "entry": "theme.json",
  "contributes": ["theme:aurora"],
  "permissions": [],
  "dependencies": {}
}
```

`theme.json`

```json
{
  "schemaVersion": 1,
  "tokens": {
    "surface": "#eef7f3",
    "text": "#203029",
    "readingWidth": "68ch"
  }
}
```

在「设置 → 插件」选择「安装插件文件」，再用「设置 → 常规 → 外观」切换。插件列表可停用或卸载本地主题。安装状态与启用设置保存在当前应用的本地配置中。

带角色的主题声明 `hostApi: "^1.2.0"`，并在包根目录同时放置 `mascot.json` 和 `mascot.webp`。角色图集使用静态 WebP，单边最大 2,048 像素。角色配置上限为 16 KiB，包含全部素材的插件包上限为 512 KiB。

`mascot.json` 使用 `schemaVersion: 1`，包含角色画布 `width`、`height`（单边最大 1,024）、图集 `atlasWidth`、`atlasHeight`、头部转动锚点 `headPivot` 和从后向前排列的 `layers`。每个图层使用 `id`、图集裁切区 `source: [x, y, width, height]` 和画布位置 `position: [x, y]`，坐标为像素整数。至少包含身体 `body` 和双侧虹膜 `pupil-left`、`pupil-right`。 [图层 ID 与校验规则](../src/core/plugins/mascot-package.ts)

## 导出

顶栏的「导出」使用点击时的草稿快照。弹窗显示格式选项、内容预览和建议文件名，点击导出后由系统保存对话框选定目标。浏览器版用下载代替保存对话框。PDF 分页和图片尺寸以生成的文件为准。

| 格式 | 效果与限制 |
| --- | --- |
| HTML | 单文件离线 HTML。内嵌样式、Mermaid 图表和获准读取的相对图片。无法加载的图片保留文字提示。 |
| PDF | 分页图像保留版式，正文文本层支持搜索和复制。可选 A4 或 Letter、方向、页边距和清晰度。 |
| PNG、JPG | 可预览单张图像或分段图片，支持 1× 或 2×。单张图像过长时可选分段 ZIP。 |

PDF、PNG 和 JPG 先在独立页面完成排版，再按所选格式渲染。预览、离线 HTML 和分页导出会处理整份文档中的公式、图表和代码。可复测的用例和平台范围见 [验收记录](VERIFICATION.zh-CN.md)。
