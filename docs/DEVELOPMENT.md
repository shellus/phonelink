# 开发、源码构建与接口说明

本文档面向二次开发、本地调试、自行构建 APK 或对接 HTTP / WebSocket API 的开发者。仅部署使用请直接参考根目录 [README.md](../README.md) 中的预构建镜像与安装包说明。

## 环境要求

- 服务端与前端：Linux、Node.js 22.18+ 与 npm
- Android APK 构建：JDK 21、Python 3、Android SDK Platform 36 与 `platform-tools`（手机端目前只构建 `arm64-v8a`）

## 本地运行服务端与前端

```bash
cp config.example.yaml config.yaml
# 按需填写 server、admin、auth.apiToken、telephony.iceServers 与 hosts[]
npm install
npm run build
npm run server
```

开发调试可使用 tmux 热重载脚本（会话名 `phonelink-dev`，包含 `server` 与 `web` 两个热重载窗口；Vite 代理默认指向 `8080`，使用其他端口时通过 `PHONELINK_PORT` 指定）：

```bash
./tmux-dev-manager.sh start    # start | stop | restart | status | health | attach
```

修改 `config.yaml`、依赖或监听地址后需重启服务进程。

## 本地构建托管端与客户端 APK

```bash
export JAVA_HOME=/path/to/jdk-21 ANDROID_HOME=/path/to/android-sdk
# 可选：复制 host/host.local.properties.example 或 client/client.local.properties.example 预置连接参数
./scripts/build-host.sh        # 产出 host/app/build/outputs/apk/debug/app-debug.apk 并校验 WebRTC ABI
./scripts/build-client.sh      # 产出 client/app/build/outputs/apk/debug/app-debug.apk
```

本地构建 Docker 镜像：

```bash
docker compose build && docker compose up -d
```

## 测试与验证

```bash
npm test                                                              # 后端配置、鉴权、协议、诊断、多线路隔离单测
npm run build                                                         # TypeScript 严格检查与前端打包
node --experimental-sqlite scripts/test-turn-media.js config.yaml     # 无 SIM 强制公网 TURN 双向 Opus 验证
```

Java 单元测试（无 Android 运行时依赖）：

```bash
mkdir -p /tmp/java-tests/audio /tmp/java-tests/call /tmp/java-tests/oem
javac -d /tmp/java-tests/audio bridge/telephony/AudioPolicyRoute.java tests/java/AudioPolicyRouteTest.java
java -cp /tmp/java-tests/audio AudioPolicyRouteTest
javac -d /tmp/java-tests/call bridge/telephony/CallState.java tests/java/CallStateTest.java
java -cp /tmp/java-tests/call CallStateTest
javac -d /tmp/java-tests/oem client/app/src/main/java/app/phonelink/client/OemProfile.java tests/java/OemProfileTest.java
java -cp /tmp/java-tests/oem OemProfileTest
```

## HTTP API 与 WebSocket 入口

- `GET /health`：公开健康检查，返回 `{ ok, hostsOnline, hostsTotal }`。
- 认证接口：`GET /api/auth/me`、`POST /api/auth/login`（支持 `{ persistent: true }` 签发 365 天设备 Token）、`POST /api/auth/logout`（支持 Cookie 与 Bearer 撤销并踢断对应 WSS）。
- 以下业务接口同时支持**网页登录 Cookie 会话**与 **`Authorization: Bearer <apiToken | persistentToken>`**：
  - `GET /api/hosts`：列出全部线路状态、电量/充电、SIM 信号/蜂窝/IMS/Wi-Fi Calling 状态与合并后的号码配置（`profiles`）；
  - `GET /api/hosts/:hostId/status`：单线路实时状态与远程切卡能力（`switchCapability`）；
  - `GET /api/hosts/:hostId/profiles`、`PUT /api/hosts/:hostId/profiles/:profileId`、`DELETE /api/hosts/:hostId/profiles/:profileId`：按设备与稳定配置身份（`profileId` / `iccid`）隔离的本机号码读取与人工绑定管理；
  - `POST /api/hosts/:hostId/profiles/:profileId/switch`：非激活号码显式确认切换（需 `{ confirm: true }` 与合法 18–22 位目标 ICCID，内置 15 秒单主机冷却保护，返回严格区分激活与业务注册的结果）；
  - `GET /api/hosts/:hostId/sms?limit=30&beforeId=&q=&number=&localProfileId=&localNumber=&sync=1`：读取/搜索/按本机号码筛选缓存短信（保留本机号码归属快照，`sync=1` 时向设备同步）；
  - `GET /api/hosts/:hostId/sms/:id`：按短信 ID 读取单条短信详情（供推送通知深链直达）；
  - `POST /api/hosts/:hostId/sms`：发送短信（支持幂等 `id` 与 `profileId` / `subscriptionId`，未激活卡拒绝发送，禁止静默回退错卡）；
  - `GET /api/hosts/:hostId/calls?limit=30&beforeId=&localProfileId=&localNumber=`：通话记录（含本机号码归属快照与筛选）；
  - `POST /api/hosts/:hostId/call/dial` / `answer` / `hangup`：发起呼叫（支持 `profileId` / `subscriptionId` 严格映射 `PhoneAccountHandle`，禁止静默回退错卡）、接听、挂断；
  - `GET /api/config/ice`：获取 WebRTC ICE/TURN 配置；
  - `GET /api/client/apk/info`、`GET /api/client/apk`：查询最新版本并下载带版本号的 Android 保活客户端安装包（`phonelink-client-v<versionName>.apk`）。
- `WSS /ws/client`：网页、主力机保活壳与 AI Agent 实时信令与 WebRTC 媒体协商通道（自动校验会话 Cookie，也兼容首帧 `{ t: "auth", token }`，支持长期设备 Token 与 `apiToken`）。
- `WSS /ws/host`：Android 托管 APK 主动上行通道（首帧 `{ v: 2, t: "auth", hostId, token }`）。
