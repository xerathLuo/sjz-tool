# 截图识别与移动端移植

桌面版在本机识别截图。Tesseract 负责读字，项目代码负责找物品格、判断分区，并把名称和图标匹配到物品 ID。使用过「更新图鉴」后，语言模型和图鉴都可以从本机加载。

## 识别流程

1. **定位物品格。** 读取 PNG 或 JPEG，按像素里的边框、格距和相对位置恢复装备区、口袋、弹挂、背包与安全箱。手机和电脑布局使用各自适合的读字范围。整图模式会过滤导航、装备栏近战槽和安全箱本体，同时保留容器内的物品。
2. **读取标签。** 对名称和数量区域裁切、放大，在后台线程运行 Tesseract.js 7.0.0，使用随包的简体中文和英文 `tessdata_fast 4.1.0` 模型。[Tesseract 语言数据](https://tesseract-ocr.github.io/tessdoc/Data-Files)
3. **匹配图鉴。** 综合名称、游戏简称、图标轮廓和颜色、品质底色及占格尺寸。房卡用卡名区分相近的图案，弹药结合口径、型号和堆叠数量。遇到冲突时留下候选，数量看不清时留空。缺少布局线索的裁图可在核对页手动分区。
4. **逐格保存。** 识别结果包括候选 ID、数量、分区和原图框。确认后，SQLite 在一个事务内替换当前角色该局的截图清单。重复出现的物品逐格保留。图片本身在内存中处理。

识别入口见 [loot-vision.cjs](../src/loot-vision.cjs)，数据缓存和逐格写入见 [service.cjs](../src/service.cjs)。

## 移植到 Android 和 iOS

识别规则、模型和图鉴格式可以复用。当前桌面 UI、文件读取、Node 工作线程和 SQLite 调用需接到移动端的对应能力。不同设备的内存、图片方向、压缩程度和系统 WebView 会影响效果，准确率和速度须在真机验证。

- **优先验证本地 WebView 路线。** 用 Web Worker 执行同版本的 JavaScript 规则和 OCR，把 Worker、WebAssembly 核心及模型随 App 打包。显式设置本地 `workerPath`、`corePath` 和 `langPath`，在飞行模式下测试首次启动。App 提供系统选图、方向处理和 SQLite。[Tesseract.js 本地部署](https://raw.githubusercontent.com/naptha/tesseract.js/v7.0.0/docs/local-installation.md)
- **若真机内存或速度达不到要求，可改用原生 Tesseract。** 保留模型和图鉴，复用或移植现有的预处理、布局判断和候选规则。对照同一批手机与电脑原图核验 ID、数量、分区和重复格，并测量首次识别耗时和内存峰值。[Tesseract 原生平台支持](https://tesseract-ocr.github.io/tessdoc/)

截图识别阶段可在设备上离线运行，所需资源为开源 OCR 运行时、语言模型和本地图鉴缓存。首次更新图鉴需要网络。若完整移植战绩同步，还需单独验证 WeGame 在移动端的登录和数据接口。
