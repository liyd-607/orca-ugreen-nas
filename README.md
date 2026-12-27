# 绿联 NAS（Orca 插件）

把绿联 NAS（UGOS Pro）接进 Orca：文件管理、Docker 运维、存储与系统巡检，共 22 个 MCP 工具。

- **插件页**：https://orca.dev/plugins/liyd-607/orca-ugreen-nas
- **通道**：绿联官方 `unc` CLI 的开放平台通道（访问令牌 `ugpoa_v1.***`，经 UGREENlink 或局域网直连）
- **凭据**：访问令牌由 `unc` 保存在本机 `~/.unc/auth.json`，插件清单与仓库里不含任何密钥

## 前置：安装并登录 unc

MCP 通过本机的绿联官方 CLI `unc` 访问 NAS（不接触账号密码）。

```bash
# 1. 安装 unc（如果还没装）
curl -fsSL https://file1-cn.ugnas.com/nas-cli/install.sh | sh

# 2. 在 NAS 的「访问令牌」页面创建令牌（ugpoa_v1.***）后登录：
unc auth login --host https://<你的 UGLINK 地址>.cn78.ug.link --token 'ugpoa_v1.***'
#   局域网也可以用：--host https://<NAS-IP>:9443

# 3. 确认登录状态
unc auth status
```

### 访问令牌的权限节点

`unc` 的每个操作都要求访问令牌带对应权限节点（创建后不能改，只能重新创建）：

| 工具分组 | 需要的权限节点 |
|---|---|
| 文件（列表/查找/读写/移动/删除/共享文件夹） | Files（文件管理） |
| Docker（总览/容器/日志/启停） | Docker |
| 系统信息、用户 | Task Manager（任务管理器）、Control Panel（控制面板） |
| 硬盘、SMART、存储池/卷 | Storage（存储） |

如果某个工具报「访问令牌权限不足」，到 NAS 重新创建一个勾选了相应权限节点的令牌，然后重新执行
`unc auth login --token <新令牌>` 即可。建议创建时全选权限节点。

## 安装

在 Orca 里：Settings → Plugins → Add marketplace，填本仓库地址

```
https://github.com/liyd-607/orca-ugreen-nas.git
```

然后在插件列表里选「绿联 NAS」并安装。安装后，MCP server 会出现在
**Settings → MCP servers → From plugins**，Orca 启动的 agent 就能直接用 `nas_*` 工具。

命令行安装：

```bash
orca plugin install liyd-607/orca-ugreen-nas
```

### 启动方式（本机启动器优先，npx 兜底）

插件的 MCP 启动命令优先使用本机启动器 `~/.local/bin/ugreen-nas-mcp`：它直接执行 Orca 已安装插件里的
`server.mjs`（离线、秒开，不会每次去 GitHub 拉取）；找不到启动器时自动回退到 `npx -y github:liyd-607/orca-ugreen-nas#v1.0.3`。

```bash
mkdir -p ~/.local/bin
cat > ~/.local/bin/ugreen-nas-mcp <<'EOF'
#!/bin/sh
NODE="/usr/local/bin/node"; [ -x "$NODE" ] || NODE="$(command -v node)"
PLUGIN="$HOME/Library/Application Support/orca/plugins/liyd-607.ugreen-nas"
H="$(cat "$PLUGIN/current" 2>/dev/null)"
if [ -n "$H" ] && [ -f "$PLUGIN/$H/server.mjs" ]; then
  exec "$NODE" "$PLUGIN/$H/server.mjs" "$@"
fi
exec npx -y github:liyd-607/orca-ugreen-nas#v1.0.3
EOF
chmod +x ~/.local/bin/ugreen-nas-mcp
```

装好后在 Orca 的 MCP 详情页点「检查连接」，显示「绿联 NAS 连接已验证」即成功。

## 能力（22 个工具）

| 分组 | 工具 |
|---|---|
| 文件 | `nas_list_dir` `nas_find_files` `nas_mkdir` `nas_rename` `nas_move` `nas_copy` `nas_delete` `nas_volumes` `nas_read_file` `nas_write_file` `nas_shares` |
| Docker | `nas_docker_overview` `nas_docker_containers` `nas_docker_container` `nas_docker_logs` `nas_docker_action` |
| 系统 / 存储 | `nas_system_info` `nas_storage_disks` `nas_disk_smart` `nas_users` `nas_logs` `nas_health_check` |

## 路径写法

- 完整路径：`/volume1/ObsidianVault/notes/a.md`
- 共享名简写：`/ObsidianVault/notes/a.md`（自动解析为 `/volume1/ObsidianVault/notes/a.md`）

## 注意

- 删除类操作默认进回收站，只有明确要求「彻底删」才用 `permanent=true`
- 批量改名/移动前先列清单给用户确认
- `nas_logs`：绿联开放通道（unc）目前不提供系统日志接口，调用会返回说明；容器日志用 `nas_docker_logs`
- `nas_docker_action` 的 `kill` 会按 `stop` 处理（unc 不提供强制 kill）
- `nas_read_file` 默认最多读取 1MB 文本

## License

MIT
