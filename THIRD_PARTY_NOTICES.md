# 第三方声明

本项目的 [Apache-2.0 许可证](LICENSE) 适用于项目自身的源码和文档。下列依赖和模型由各自的权利人授权。完整依赖版本由 `package-lock.json` 记录。

| 组件 | 用途 | 上游许可 |
|---|---|---|
| Tesseract.js 和 Tesseract.js Core 7.0.0 | 在本机工作线程运行 OCR | [Apache-2.0](https://github.com/naptha/tesseract.js/blob/v7.0.0/LICENSE.md) · [Core 及其第三方组件](https://github.com/naptha/tesseract.js-core) |
| tessdata_fast 4.1.0 | 简体中文和英文 LSTM 语言模型 | [Apache-2.0](https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/LICENSE) |
| Electron 44.11.6 | Windows 桌面运行环境 | [MIT](https://github.com/electron/electron/blob/v44.11.6/LICENSE) · Chromium 等依赖的许可随 Electron 二进制分发 |
| pngjs 7.0.0 | 读写 PNG | [MIT](https://github.com/pngjs/pngjs/blob/main/LICENSE) |
| jpeg-js 0.4.4 | 解码 JPEG | [BSD-3-Clause](https://github.com/jpeg-js/jpeg-js/blob/v0.4.4/LICENSE) · 解码器源文件采用 [Apache-2.0](https://github.com/jpeg-js/jpeg-js/blob/v0.4.4/lib/decoder.js) |

`src/loot-data` 中的 `chi_sim.traineddata.gz` 和 `eng.traineddata.gz` 是上游模型的 gzip 压缩副本，解压后的模型内容与上游一致。同目录的 [模型许可证](src/loot-data/tessdata-LICENSE.txt) 随模型分发。

物品目录、地图表和游戏图标来自腾讯相关服务，由用户在应用中主动更新并缓存在本机。《三角洲行动》和 WeGame 的游戏内容及标识适用权利人的条款。[腾讯游戏许可及服务协议](https://game.qq.com/contract.shtml)
