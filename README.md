# dsh-tailscale-serve

把当前 DSH Web 界面发布到你的 **tailnet HTTPS** 上，只依赖 `tailscale` 命令，不依赖任何其他插件。

手机、笔记本等装了 Tailscale 并登录同一 tailnet 的设备，直接打开
`https://<你的机器名>.<tailnet>.ts.net/` 就能用当前 DSH —— 不需要 URL token，
不需要管理密码；不在 tailnet 里的设备连不上，因为只有 tailscaled 在监听该端口。

## 工作原理

```
browser ──HTTPS──▶ tailscaled（终止 TLS，仅 tailnet 可达）
                 ──HTTP──▶ 127.0.0.1:<临时端口>（本插件的桥）
                 ──HTTP──▶ 127.0.0.1:<dsh 端口>（ctx.webServer）
```

DSH 的 API/WebSocket 校验 Host/Origin 并绑定 `dsh-auth-*` 会话 cookie。
`tailscale serve` 会改掉 Host，所以插件在本机临时端口起一个桥：把 Host/Origin
改写回 loopback 地址，并通过 DSH 的 `webserver/entry-url` 事件取得带启动令牌的
入口 URL，再用它换取一个 loopback 权限的会话 cookie 后重放。桥只监听
`127.0.0.1`，因此除 Tailscale 之外没有额外攻击面。

## 对 tailscale 的改动范围（有意保持最小）

- 只启动**一条前台** `tailscale serve --https=<port> --yes http://127.0.0.1:<桥端口>`；
  前台进程退出即撤销映射，所以停用/卸载插件时映射自动消失。
- 启动前读取 `tailscale serve status --json`；若该 `主机名:端口` 已有其他 handler，
  **拒绝覆盖**并提示换端口或由你手动删除。
- 不调用 `tailscale set / up / down / cert`，不写 `serve --bg`，不调用
  `serve reset` / `serve clear`，不自动 sudo，不修改 tailscale 偏好设置。

## 前置条件

1. 本机已登录 tailscale 且 `tailscale status` 显示 Running。
2. tailnet 已启用 **MagicDNS** 与 **HTTPS Certificates**
   （管理后台 → DNS / HTTPS 证书）。首次 serve 时 tailscaled 会自动申请证书，约 10–60 秒。
3. 允许你的用户使用 `tailscale serve`。若日志提示
   `Access denied: serve config denied`，执行一次（需要你自己执行，插件不会自动 sudo）：
   ```bash
   sudo tailscale set --operator=$USER
   ```

## 安装 / 卸载

可通过 [npm](https://www.npmjs.com/package/dsh-tailscale-serve) 获取 `dsh-tailscale-serve`，或克隆源码后从本地目录安装。

```bash
git clone https://github.com/iceleaf916/dsh-tailscale-serve.git
```

在本仓库目录用 dsh 的插件安装器安装（`plugin_manager`，target 为本目录绝对路径），
或在插件市场里以本地目录安装。卸载/停用插件后，前台 serve 子进程被终止，映射随之消失。

## 设置 → Tailscale Serve

首次启动默认开启 HTTPS 映射，端口为 **443**。在本机或 tailnet 中打开设置页即可管理。

- **关闭**会撤销本插件的映射、关闭回环桥并取消重试。Tailscale 和本机 DSH 继续运行。
  如果你正在远程访问，关闭后需从本机 DSH 重新开启。
- **开启**会使用当前端口启动映射。**重启**会先停止现有映射再启动，远程连接会短暂中断。
- **HTTPS 端口**可填 1 到 65535 的整数。运行中点击「保存端口」会检查目标端口是否已有 Serve 映射。
  若存在冲突，原映射保持不变。切换成功后请用新地址访问，例如 `https://host.ts.net:8443/`。
  关闭时修改端口只保存设置。

开关和手动指定的端口保存在当前 DSH profile 目录的 `dsh-tailscale-serve.json` 中，
重启 DSH 后仍然有效。设置页保存的端口优先于下方配置文件里的 `httpsPort`。

页面每 3 秒刷新一次，显示访问地址、进程、回环桥、最近错误和重试时间。
状态查询和控制请求均通过 DSH 的 `connection.admit` 鉴权。

> 首次安装（或升级到带设置页的版本）后，需要**重启一次 DSH 客户端**才会出现该设置页。
> 原因在 DSH 的客户端模块系统：它按 Loader 条目缓存包清单，进程启动时扫描一次；
> 安装到已运行的宿主里时，缓存里还是没有 `dsh.client` 的旧结果，无法原地刷新。
> 插件宿主半区（serve 转发、状态路由）会立即生效，只有浏览器半区需要重启加载。

## 配置（`cordis.patch.yml` 中的 `config`）

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `httpsPort` | `443` | tailnet 上对外服务的 HTTPS 端口；非 443 时 URL 形如 `https://host.ts.net:8443/` |
| `tailscaleBin` | `tailscale` | tailscale CLI 路径 |
| `retryMs` | `20000` | tailscale 尚未就绪时的重试间隔（毫秒，5s–300s） |

## 验证

```bash
# 映射是否存在
tailscale serve status

# 本机通过 MagicDNS 名称访问（CorpDNS 关闭时用 --resolve 指向 100.x 地址）
curl --resolve <name>.ts.net:443:<tailscale-ip> https://<name>.ts.net/
```

浏览器里打开同一个 URL 应直接进入 DSH 界面。

## 访问控制

- 只有 tailnet 内的设备能到达 tailscaled 的 HTTPS 服务端口；插件本身不改 tailnet ACL，
  也不在 DSH 里新增账号或密码。
- 桥会拒绝携带**外部 Origin** 的 HTTP/WebSocket 请求（403），防止你在浏览网页时
  被第三方页面借用会话调用本机 DSH；不带 `Origin` 的 curl/CLI 请求不受影响。

## 已知边界

- tailscaled 停止、退出 tailnet 或证书过期未续期时，远程访问不可用；插件会在日志里
  给出原因并按 `retryMs` 重试。
- 若 DSH 进程被 `SIGKILL`（插件来不及善后），前台 serve 子进程可能残留并继续持有映射；
  再次启用时插件会检测到该 `主机名:端口` 已有 handler 并拒绝覆盖。此时先结束残留进程
  （`pgrep -af 'tailscale serve'`）再启用，或手动 `tailscale serve reset`。
- 某些插件会在页面里注入指向 `127.0.0.1` 的绝对地址（例如 billion-context 的
  `__BILI__`），远程浏览器无法访问那个 loopback 端口；这与本插件无关。

## 发布到 npm（维护者）

推送到 `main` 或提交 PR 时，GitHub Actions 会在 Node.js 20 和 24 上运行测试并加载打包后的入口。
发布正式版时，在最新的 `main` 上执行以下命令。兼容性修复用 `patch`，新增功能用 `minor`。

```bash
npm test
npm version patch
git push --atomic origin main --follow-tags
```

只有推送与 `package.json` 版本一致的 `vX.Y.Z` 标签且检查通过后，
[发布工作流](https://github.com/iceleaf916/dsh-tailscale-serve/actions/workflows/publish.yml)
才会通过 npm Trusted Publishing（OIDC）公开发布并生成来源证明。无需配置 npm 令牌。
