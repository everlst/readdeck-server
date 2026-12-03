# 依赖检查记录

检查日期：2026-12-03。对象：当前发布的 `package-lock.json`（应用版本 `2.1.8.5` ）。

`npm audit` 报告 **0 个安全漏洞**（ `found 0 vulnerabilities` ）。

本轮已完成以下生产依赖安全升级与弃用迁移：

| 依赖 | 升级后锁定版本 | 说明 |
| --- | --- | --- |
| express | `4.22.3` | 同步将传递依赖 `body-parser`, `path-to-regexp`, `proxy-addr`, `qs` 升至已修复版本 |
| sharp | `0.35.6` | 修复此前 libvips、libheif、librsvg 相关安全公告 |
| undici | `6.29.1` | 修复此前 5 项安全公告 |
| multer | `2.5.0` | 由已弃用的 1.x 迁移至受支持的 2.x |

公告和修复版本可能变化，后续维护发布前仍应重新运行 `npm audit` 、完整 `npm test` 与 `npm run test:docker` 。
