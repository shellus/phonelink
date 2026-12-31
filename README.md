# PhoneLink

**把备用机上的手机卡，变成主力机里随时可用的第二部手机。**

国内号、海外号、多张 eSIM 插在家里一台备用 Android 手机上，主力机装一个 PhoneLink 客户端，在任何网络下都能用这些号码接打电话、收发短信。来电时锁屏全屏响铃，接起来就是正常通话；验证码短信到了点一下就复制；要用哪个 eSIM 号，远程切过去即可。

服务端、托管端、客户端全部自建，不依赖第三方转发服务、FCM 推送或 `ntfy`。

<p align="center">
  <img src="./docs/architecture.svg" width="100%" alt="PhoneLink 全链路自托管架构图" />
</p>

<p align="center">
  <img src="./docs/screenshots/demo-call.gif" width="240" alt="来电接听、免提与挂断" />
  &nbsp;
  <img src="./docs/screenshots/demo-sms.gif" width="240" alt="验证码短信到达、复制与回复" />
  &nbsp;
  <img src="./docs/screenshots/demo-esim-switch.gif" width="240" alt="远程切换 eSIM" />
</p>
<p align="center"><sub>来电接听 · 免提 · 挂断　｜　验证码到达即复制 · 会话内回复　｜　远程切换 eSIM（2 倍速）</sub></p>

## 能做什么

### 用备用机的号码打真电话

不是“来电提醒”，而是真正的双向通话：对方打进备用机的号码，主力机响铃、接听、说话，和用本机打电话一样；也可以在主力机上选好卡直接拨出。

- 语音走公网 WebRTC/Opus，经自建 coturn 中继，5G、Wi-Fi、外地都能用。
- 托管端在系统层采集和注入通话音轨（`AudioPolicyRoute` / `INCALL_MUSIC`），对方听到的就是普通手机通话。
- 按 `TelephonyRegistry` 精确通话状态控制麦克风，对方真正接通前不开麦；音频全程不落盘。
- 通话中可切换听筒/免提、静音；挂断后音频模式立即复位，不会压低后续铃声和短信提示音。

### 锁屏也能接到来电

客户端常驻一条前台通知维持 WSS 长连接（25 秒心跳、网络切换与链路变化主动防抖重连、Doze 休眠闹钟唤醒重连、15 分钟系统 `JobScheduler` 自愈看门狗、亮屏/解锁通知自愈），实测日常耗电只增加约 1%～3%。

- 锁屏时亮屏弹出**全屏来电界面并外放响铃**，解锁状态下顶部横幅弹出；
- 点击短信通知直达对应会话，点击来电通知直接接听；
- 内置 Android 全品牌保活引导（自动识别小米 HyperOS/MIUI、华为 HarmonyOS/EMUI、荣耀 MagicOS、OPPO/一加/realme ColorOS、vivo/iQOO OriginOS、三星 One UI、魅族 Flyme 与原生 Android，直达对应省电策略、自启动/后台管理、锁屏/悬浮窗与全屏通知设置，并核验电池无限制、小米 `MILLET_NO_RESTRICT_APP` 与系统后台限制状态），展示 Android 11+ 历史退出原因诊断，并提供“5 秒后触发锁屏来电”自测按钮。

### 一台备用机，管多张卡

- 实体卡与 eSIM 混用，每张卡都有自己的号码、信号格数 / dBm、蜂窝制式、IMS 与 Wi-Fi Calling 状态；托管机电量和充电状态一并上报。
- **远程切换 eSIM**：在主力机上点“切换”，托管机自动亮屏、通过 SIM 卡 STK 菜单启用目标配置、切完息屏，并核实目标 ICCID 已激活、网络已注册后才报告成功。
- 每条短信和通话都记录当时使用的本机号码；未激活的卡禁止发信和拨号，避免静默换成另一张卡发送或拨出、产生意外扣费。
- 支持多台托管机（多线路），数据、接口与实时事件按线路完全隔离。

### 像原生 App 一样顺手

- 底部四个 Tab：电话 / 短信 / 通话 / 设置；单层页头，无双顶栏。
- 短信按号码聚合成会话，验证码自动识别为胶囊，一点即复制。
- 会话、写短信、编辑号码等二级页都写入历史记录，系统返回键行为符合预期。
- 浅色 / 深色主题，与 Android 状态栏同步；设置页内检查更新、一键下载新版客户端。

## 界面预览

| 拨号 | 短信会话 | 对话详情 | 通话记录 | 设备与 SIM |
| :---: | :---: | :---: | :---: | :---: |
| <img src="./docs/screenshots/dialer.png" width="160" alt="拨号" /> | <img src="./docs/screenshots/sms-list.png" width="160" alt="短信会话" /> | <img src="./docs/screenshots/sms-thread.png" width="160" alt="对话详情" /> | <img src="./docs/screenshots/calls.png" width="160" alt="通话记录" /> | <img src="./docs/screenshots/settings.png" width="160" alt="设备与 SIM" /> |
| <img src="./docs/screenshots/dialer-dark.png" width="160" alt="拨号（深色）" /> | <img src="./docs/screenshots/sms-list-dark.png" width="160" alt="短信会话（深色）" /> | <img src="./docs/screenshots/sms-thread-dark.png" width="160" alt="对话详情（深色）" /> | <img src="./docs/screenshots/calls-dark.png" width="160" alt="通话记录（深色）" /> | <img src="./docs/screenshots/settings-dark.png" width="160" alt="设备与 SIM（深色）" /> |

> 截图与动图均为脱敏演示数据，由 `scripts/capture-readme-media.mjs` 生成。锁屏全屏来电为 Android 原生界面，未包含在浏览器录制中。

## 仓库结构

```text
server/            Node.js 服务端（ESM + node:sqlite + ws + @roamhq/wrtc）
src/               React 19 + Vite PWA 前端（单层页头 + 四 Tab 原生移动交互、全屏二级页、深浅色主题）
host/              Android 托管 APK Gradle 工程（app.phonelink.host，插卡备用机特权进程）
ios/               iPhone 客户端 Xcode 工程（WKWebView 控制台 + 后台长连接 + 本地通知来电，产出未签名 IPA）
client/            Android 主力机保活壳 APK Gradle 工程（app.phonelink.client，WSS 保活 + 锁屏来电 + WebView 桥接）
bridge/telephony/  托管 APK 特权进程复用的 Android 精确信令与通话音频逻辑
scripts/           host/client APK 构建、有线激活、ABI 校验、无 SIM TURN 双向媒体验证与 README 演示素材录制脚本
deploy/            Docker Compose 部署模板与 systemd 服务单元模板（根目录 Dockerfile 构建服务端镜像）
tests/             Node 后端/鉴权/多卡测试与 Java AudioPolicyRoute 单元测试
```

## 快速安装与配置（推荐：预构建镜像与安装包）

无需安装 Node.js、JDK 或 Android SDK，直接使用 [GitHub Releases](https://github.com/shellus/phonelink/releases/latest) 的预构建安装包与 GHCR 多架构 Docker 镜像（`linux/amd64` + `linux/arm64`，已内置最新版客户端 APK）即可完成部署。

### 1. 启动服务端（Docker Compose）

```bash
mkdir -p /opt/phonelink/config /opt/phonelink/data && cd /opt/phonelink
curl -fsSL https://raw.githubusercontent.com/shellus/phonelink/main/deploy/docker-compose.yml -o docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/shellus/phonelink/main/config.example.yaml -o config/config.yaml
# 编辑 config/config.yaml：填写真实 admin.password、auth.apiToken、telephony.iceServers 与 hosts[]，
# 并将 server.host 改为 0.0.0.0、stateDbPath 改为 /data/phonelink.db
chown -R 1000:1000 config data
docker compose pull && docker compose up -d
curl -fsS http://127.0.0.1:8080/health
```

- `config/` 需以目录挂载。将 `admin.password` 填为明文密码（UTF-8 不超过 72 字节）后启动，服务端会自动以 bcrypt cost 12 哈希原子写回原字段（保留注释与其他配置）。修改密码时，填入新密码或替换 bcrypt 哈希后重启服务，所有设备都需要重新登录，`auth.apiToken` 不受影响。
- 网页登录默认下发 7 天 `HttpOnly` / `SameSite=Lax` / HTTPS `Secure` 会话 Cookie；原生客户端自动换取 365 天设备会话 Token。
- TURN 中继（如 `coturn`）需要宿主机网络与 UDP 端口段，建议直接运行在宿主机，并将公网地址与凭据填入 `telephony.iceServers`。
- 不使用容器时，也可参考 `deploy/phonelink.service` 以 systemd 运行。

#### 配置 HTTPS 反向代理

服务需要可从手机访问的域名与受信任的 HTTPS 证书。以下 Nginx 片段适用于直接接收客户端连接的 HTTPS `server` 块（网页与两个 WebSocket 路径共用同一域名）：

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
    proxy_buffering off;
}
```

### 2. 安装并激活备用机托管端 APK（插卡备用机）

从 [GitHub Releases](https://github.com/shellus/phonelink/releases/latest) 下载 `phonelink-host-v*.apk` 与 `activate-host.sh`（支持 `arm64-v8a` Android 12+ 设备）：

```bash
adb install -r phonelink-host-v*.apk
```

首次打开托管端 App，填写服务端地址、`hostId` 与对应的 `token`（与 `config.yaml` 中 `hosts[]` 一致），然后通过 USB 执行有线激活命令，激活完成后即可拔线运行（手机每次重启后需重新执行一次激活）：

```bash
adb shell "$(cat activate-host.sh)"
```

激活命令会同时授予 Android 13+ 通知权限。若需使用远程 STK 切卡，建议关闭托管机锁屏密码以支持息屏自动唤醒切卡。常用维护命令：

```bash
adb shell content call --uri content://app.phonelink.host.bridge --method status
adb shell content call --uri content://app.phonelink.host.bridge --method deactivate
```

> **国产 ROM 验证码短信设置提示**：托管端已支持从高优先级 `SMS_RECEIVED` 广播直接解析 PDU 与 `content://sms` 双通道去重入库；但部分国产 ROM 默认开启「验证码安全保护 / 禁止第三方应用读取验证码短信」，会在系统层同时屏蔽 `content://sms` 查询甚至拦截短信广播。若发现普通短信正常但验证码收不到，请在托管机关闭对应开关：
> - **OPPO / 一加 / realme（ColorOS）**：短信 App 右上角「设置 → 验证码安全保护 / 安全保护」或系统「设置 → 隐私 → 权限管理 → 短信」中关闭「禁止第三方应用读取验证码短信」；
> - **小米 / 红米（HyperOS / MIUI）**：系统「安全中心 / 手机管家 → 应用管理 → 权限 → 应用权限管理」中为短信相关组件关闭通知类/验证码短信拦截，并在短信设置中关闭「安全保护」；
> - **vivo / iQOO（OriginOS）**：系统「设置 → 隐私 → 权限管理 → 短信」关闭「禁止第三方应用读取验证码短信」；
> - **华为 / 荣耀（HarmonyOS / MagicOS）**：短信 App「设置 → 验证码安全保护」关闭对应保护开关。

### 3. 安装主力机保活客户端 APK

面向 Android 8.0+（API 26+）主力机（自动适配小米、华为、荣耀、OPPO/一加/realme、vivo/iQOO、三星、魅族及原生 Android）：

- 直接从 [GitHub Releases](https://github.com/shellus/phonelink/releases/latest) 下载 `phonelink-client-v*.apk` 安装；
- 或用浏览器登录已部署的网页控制台，进入底部「设置 → 下载 Android 保活客户端」直接下载（GHCR 镜像已内置对应版本 APK，后续可在「设置 → 检查更新」一键覆盖升级）。

> v1.0.4 及更早 Release 的 APK 签名不固定，从这些版本升级客户端或托管端时需先卸载旧版再安装；之后的 Release 使用固定签名，可直接覆盖升级。

首次打开客户端输入服务端地址与管理员账号密码登录；随后进入底部「设置 → 后台保活与锁屏来电引导」按当前机型完成 4 项系统保活配置（电池无限制、自启动/后台管理、锁屏显示或悬浮窗、全屏来电通知），并在最近任务中锁定应用，最后点击「5 秒后触发锁屏来电测试」锁屏验证即可。

### 4. 安装 iPhone 客户端（实验性，需自签或侧载）

面向 iOS 16+。从 [GitHub Releases](https://github.com/shellus/phonelink/releases) 下载 `phonelink-ios-v*-unsigned.ipa`，用 AltStore、SideStore、Sideloadly 等工具以自己的 Apple ID 签名安装。安装包不需要推送等付费权限，免费 Apple ID 也可以签名，但签名 7 天到期，需在到期前续签。

首次打开填写服务端地址与管理员账号登录，并允许通知；然后在「设置 → 后台保活与锁屏来电引导」点击「5 秒后触发锁屏来电测试」，锁屏验证响铃。

iPhone 版与 Android 版的差别：

- 来电是带铃声的系统通知，不是全屏来电界面；点击通知并解锁后自动接听，长按通知可直接挂断。
- 后台连接依靠循环播放静音维持，会增加耗电。在多任务界面上划关闭 App、重启手机或签名到期后收不到来电和短信，需重新打开 App。
- 静音开关与专注模式会屏蔽铃声，请在专注模式中允许 PhoneLink。
- 通话时请停留在 App 内且不要锁屏，否则麦克风可能被系统静音；暂不支持在 App 内切换听筒与免提。

## 从源码开发、构建与 API

本地调试、从源码构建 APK / Docker 镜像、单元测试以及完整的 HTTP API / WebSocket 协议说明请参见 [docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md)。

## 首次验收

1. 登录后在「设置」页确认托管机在线，核对每个卡槽对应的本机号码；系统读不到号码时可手动绑定。多台托管机分别检查。
2. 用自己的测试号码验证短信收件归属与原卡回复，通话时确认两端都能听到对方声音。
3. 远程切换 eSIM 前确认托管机已解锁（或未设锁屏密码）、无通话、Wi-Fi 稳定且目标 ICCID 正确。切换时两张卡都可能重新注册网络；超时后先查看实际激活状态，不要连续重复操作。
4. 停用时执行上文的 `deactivate` 命令并在应用中停止托管。不要把 `config.yaml`、数据库、调试日志、密钥或预置了凭据的 APK 发布出去。

## 兼容性与使用条件

| 能力 | 使用条件 |
| --- | --- |
| 系统与架构要求 | **插卡备用机托管端**（`phonelink-host`）：Android 12+（API 31+）、`arm64-v8a`，免 Root（通过 ADB 有线激活 shell 特权进程，不支持 Android 11 及更早系统）；**主力机客户端**（`phonelink-client`）：Android 8.0+（API 26+）；**iPhone 客户端**（实验性）：iOS 16+，需自签或侧载。 |
| 双向通话 | 依赖系统电话信令与通话音频路由，不同厂商、ROM 与版本可能有差异，建议先在自己的设备上测试双向人声。 |
| 收发短信 | 需要运营商开通对应业务。系统读不到本机号码时，可在「设置」页手动绑定。 |
| 远程切换 eSIM | 通过 SIM 卡 STK 菜单切换，已在 Redmi K40（HyperOS / Android 13）+ BeeSIM V1.3.6 上实测往返切换；需托管机已解锁且菜单匹配，切卡时可能短暂断网。 |
| Wi-Fi Calling | 可查看注册状态，实际能否使用取决于运营商、设备与网络。 |
| 实时提醒 | 安装 Android 客户端并完成保活设置后可锁屏接收；iPhone 客户端需保持在后台运行；仅使用网页时需页面保持连接。 |

> 只在自己拥有或获准管理的设备上使用。托管机通过 ADB 激活具有 shell 权限的进程，服务端能读取短信并处理通话音频，请使用可信服务器并妥善保管凭据。电话、短信与漫游仍按运营商套餐计费。

## 与同类方案对比

| | PhoneLink | [SmsForwarder](https://github.com/pppscn/SmsForwarder) | [SMS Gateway for Android](https://github.com/capcom6/android-sms-gateway) | [KDE Connect](https://kdeconnect.kde.org/) | [AirBridge](https://github.com/mixsad/AirBridge) |
| --- | :---: | :---: | :---: | :---: | :---: |
| 远程收发短信 | ✅ | ✅ 转发 + 远程发信 | ✅ API | ✅ 同一局域网 | ⚠️ 仅转发 |
| 跨公网双向语音通话 | ✅ | ❌ 仅来电提醒 | ❌ | ❌ 仅来电提醒 | ❌ 仅运营商呼转 |
| 主力机锁屏全屏来电 | ✅ | ❌ | ❌ | — 桌面端 | ⚠️ 需运营商呼转 |
| 远程切换 eSIM | ✅ | ❌ | ❌ | ❌ | ❌ |
| 完全自建、无第三方推送 | ✅ | ⚠️ 依赖所选推送渠道 | ✅ 本地模式 | ✅ | ✅ 自建 ntfy |

PhoneLink 只做双向短信和真人双向通话，不做通知转发、邮件推送或 AI 代接；需要把短信转发到 IM / Webhook 的场景，SmsForwarder 更合适。

## 兼容性反馈与许可证

在其他机型上跑通后，欢迎[提交兼容性反馈](https://github.com/shellus/phonelink/issues)，附上机型、Android / ROM 版本，以及收发短信、双向人声与切卡各自的测试结果；提交前请移除手机号、短信正文、卡片标识与令牌。

PhoneLink 原创代码采用 [MIT 许可证](LICENSE)。随仓库分发的 Gradle Wrapper 采用 [Apache-2.0](LICENSES/Apache-2.0.txt)，其他依赖各自遵循上游许可证。
