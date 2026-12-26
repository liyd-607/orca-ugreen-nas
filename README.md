# 绿联 NAS（Orca 插件）

把绿联 NAS（UGOS Pro）接进 Orca：文件管理、Docker 运维、硬盘健康巡检，22 个 MCP 工具。

- **插件页**：https://orca.dev/plugins/liyd-607/orca-ugreen-nas
- **能力清单**：[能力说明](#能力)
- **凭据**：只存本机（`.env` / macOS 钥匙串），插件清单里不含任何密码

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

## 配置

插件清单里的 `env` 给出默认的 NAS 地址与账号（`UGREEN_HOST` / `UGREEN_USERNAME` / `UGREEN_SMB_USER`）。
密码不写进仓库，由 macOS 钥匙串提供：

```bash
security add-internet-password -U -a liyd -s <NAS_IP> -w '<密码>' -r 'smb ' -l 'NAS SMB'
```

也可以在 `~/.config/ugreen-nas/.env` 里放连接配置（权限 600）：

```
UGREEN_HOST=192.168.3.5
UGREEN_PORT=9443
UGREEN_USERNAME=liyd
UGREEN_SMB_USER=liyd
UGREEN_INSECURE_TLS=true
```

## 能力

| 分组 | 工具 |
|---|---|
| 文件 | `nas_list_dir` `nas_find_files` `nas_mkdir` `nas_rename` `nas_move` `nas_copy` `nas_delete` `nas_volumes` `nas_read_file` `nas_write_file` |
| Docker | `nas_docker_overview` `nas_docker_containers` `nas_docker_container` `nas_docker_logs` `nas_docker_action` |
| 系统 | `nas_system_info` `nas_storage_disks` `nas_disk_smart` `nas_users` `nas_shares` `nas_logs` `nas_health_check` |

### 两条通道

| 通道 | 路径写法 | 可用性 |
|---|---|---|
| SMB | `/共享名/子路径` | 依赖账号密码，不受 UGOS 登录保护影响，**默认优先** |
| Web API | `/volume1/...` | 需要登录；被 UGOS「IP 登录保护」挡住时不可用 |

SMB 通道会自动复用本机已有的共享挂载点（`~/.nas-mounts/<共享名>`），不额外占用 NAS 的并发连接数。

## 注意

- 删除类操作默认进回收站，只有明确要求「彻底删」才用 `permanent=true`
- 批量改名/移动前先列清单给用户确认
- Web API 通道若返回 `IP address restricted`，是 UGOS 的登录保护，不是插件故障：
  用手机热点登录 NAS 网页端 → 控制面板 → 安全 → 解除限制，或改用访问令牌
- 凭据只在本机，仓库与插件清单里都没有密码

## License

MIT
