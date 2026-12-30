# 别人的东西

本仓库的代码按 [MIT](./LICENSE) 授权，下面这些除外，按各自的许可证来。

| 位置 | 是什么 | 许可证 |
| --- | --- | --- |
| `packages/sim/src/rp2040-bootrom.ts` | 树莓派 RP2040 的 bootrom，© 2020 Raspberry Pi (Trading) Ltd. | BSD-3-Clause，全文在文件开头 |
| `packages/sim/test/fixtures/uno-demo.hex` | 测试固件，用 Arduino AVR 核心、Adafruit GFX 和 SSD1306 库编译，源码是同目录的 `uno-demo.ino` | 各库自己的许可证 |
| `packages/sim/test/fixtures/g030-demo.hex` | 测试固件，用 ST 官方 HAL 编译，源码是 `g030-demo.c` | ST 的许可证 |
| `packages/sim/test/fixtures/f103-demo.hex`、`ch32v203-demo.hex` | 测试固件，用 STM32duino 和沁恒的 Arduino 核心编译，源码是 `arduino-demo.ino` | 各库自己的许可证 |
| `packages/sim/test/fixtures/f103-arith.hex`、`f103-core.hex`、`ch32v203-arith.hex` | 测试固件，源码是 `arith.c`、`f103-core.c` | MIT |
| `packages/sim/test/fixtures/ch32v003-demo.hex` | 测试固件，用 [ch32fun](https://github.com/cnlohr/ch32fun) 编译，源码是 `ch32v003-demo.c` | MIT |
| `apps/desktop/schematics`、`gifts`、`shelf` | 从嘉立创EDA 导出的原理图、板子 3D 和渲染图 | 里面的器件符号、封装、3D 模型归原作者，不在 MIT 授权范围内 |
| `community/bricks` | 大家发布的电路积木 | [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/deed.zh-hans)，归各自的作者 |

npm 依赖没有放进仓库。打安装包时会把用到的每个包的许可证原文收进 `THIRD_PARTY_NOTICES.md`。

灵鹊是独立项目，不是嘉立创或 EasyEDA 的官方产品。
