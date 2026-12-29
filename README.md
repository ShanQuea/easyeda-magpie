<div align="center">
  <img src="apps/desktop/shell/icons/icon.png" width="112" alt="">
  <h1>灵鹊 · EasyEDA Magpie</h1>
  <p>说一句话，AI 在嘉立创EDA 里把板子画出来。</p>
  <p><a href="https://github.com/ShanQuea/easyeda-magpie/releases/latest"><b>下载 Windows 安装包</b></a></p>
</div>

![说想做什么](docs/images/new.jpg)

不会画板也能用：说想做什么，在旁边看着它画，哪里不满意就直接说。画完是一份正常的嘉立创EDA 工程，打开就能接着改。

| 画原理图 | 摆件、连线 |
| --- | --- |
| ![画原理图](docs/images/draw.jpg) | ![摆件和连线](docs/images/board.jpg) |

## 安装

到 [Releases](https://github.com/ShanQuea/easyeda-magpie/releases/latest) 下载 `Magpie_*_x64-setup.exe`，双击安装。支持 Windows 10 / 11。

安装包没有签名证书，Windows 可能弹「已保护你的电脑」：点「更多信息」→「仍要运行」。

- 选样子、改灯光、试玩：装好就能玩。
- 画真板子：要装嘉立创EDA 专业版。
- 用一句话做别的东西：在左下角「AI」里接上自己的模型。密钥只存在你自己电脑上。

AI 会出错，下单前自己看一遍检查结果。大电流、接市电、带锂电池的板子，请找懂的人把关。

## 从源码跑

需要 Windows 和 Node.js 22 以上。

```sh
npm install
npm run dev
```

## 许可证

[MIT](./LICENSE)。第三方内容见 [NOTICE](./NOTICE.md)。
