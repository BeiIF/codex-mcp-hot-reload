# Codex MCP Hot Reload

这个插件提供一个通用的 MCP stdio supervisor：Codex 连接 supervisor，supervisor 再启动真正的 MCP worker。监控到指定源码或运行时配置变化后，只有在没有未完成请求时才替换 worker，并向 Codex 发送 `notifications/tools/list_changed`。

## 通用配置

supervisor 不包含任何特定 MCP、工作目录、账号或凭据。把它作为 MCP server 的启动命令，并通过环境变量指定真正的 worker：

```json
{
  "mcpServers": {
    "my-mcp-hot-reload": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-supervisor.mjs"],
      "env": {
        "MCP_WORKER_COMMAND": "node",
        "MCP_WORKER_ENTRY": "/absolute/path/to/server.mjs",
        "MCP_WORKER_CWD": "/absolute/path/to/project",
        "MCP_WATCH_PATHS": "/absolute/path/to/src;/absolute/path/to/config.json"
      }
    }
  }
}
```

`MCP_WORKER_ARGS_JSON` 可以替代 `MCP_WORKER_ENTRY`，适用于需要多个 worker 参数的命令。`MCP_WATCH_PATHS` 为空时，supervisor 仍可代理 MCP，但自动重载会关闭。

## Juniper 示例

`examples/juniper.mcp.json` 仅是当前 Juniper 仓库的接入示例，不会被插件自动加载。Juniper 的正式账号和运行时配置仍由本机 Codex 配置管理。

- `MCP_WORKER_COMMAND`：worker 启动命令，默认使用当前 Node。
- `MCP_WORKER_ARGS_JSON`：worker 参数 JSON 数组；未设置时使用必填的 `MCP_WORKER_ENTRY`。
- `MCP_WORKER_ENTRY`：worker 入口文件；与 `MCP_WORKER_ARGS_JSON` 二选一。
- `MCP_WORKER_CWD`：worker 工作目录，默认当前工作目录。
- `MCP_WATCH_PATHS`：以分号分隔的文件或目录；未设置时关闭自动重载。
- `MCP_RELOAD_DEBOUNCE_MS`：变更合并等待时间，默认 400ms。
- `MCP_SUPERVISOR_LOG=1`：把生命周期诊断写入 stderr，不污染 MCP stdout。

此版本只处理 JSONL stdio MCP。它不会连接或注入 Codex 桌面进程的私有 IPC，也不会自动修改现有 MCP 配置。
