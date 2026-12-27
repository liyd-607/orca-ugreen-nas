#!/usr/bin/env node
/**
 * 绿联 NAS（UGOS Pro）MCP Server — OpenCLI（unc）通道
 *
 * 通过绿联官方 `unc` CLI 的开放平台访问令牌访问 NAS：
 *   文件管理、Docker 运维、存储/系统巡检，共 22 个工具。
 *
 * 依赖：本机已安装 `unc`（~/.local/bin/unc）并已登录：
 *   unc auth login --token 'ugpoa_v1.***' --host https://<uglink-id>.cn78.ug.link
 *
 * 零 npm 依赖：直接实现 MCP stdio（newline-delimited JSON-RPC 2.0）。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const VERSION = "1.0.3";
const UNC_BIN = process.env.UNC_BIN || path.join(os.homedir(), ".local", "bin", "unc");
const DEFAULT_TIMEOUT_MS = 120000;

// ---------------------------------------------------------------------------
// unc（OpenCLI）调用封装
// ---------------------------------------------------------------------------

function firstLine(s, max = 500) {
  return String(s ?? "").split(/\r?\n/)[0].slice(0, max);
}

function makeUncError(data, stderr = "") {
  const raw =
    data?.error ||
    data?.message ||
    (Array.isArray(data?.items)
      ? data.items.map((i) => i?.error).filter(Boolean).join("；")
      : "") ||
    "";
  const detail = raw || stderr || "未知错误";
  const scopeDenied =
    /token does not grant this method|scope_denied|not authorized for this method/i.test(detail) ||
    data?.error_detail?.subtype === "scope_denied";

  let msg = detail;
  if (scopeDenied) {
    msg =
      "访问令牌权限不足：当前绿联开放平台访问令牌没有该操作对应的权限节点。" +
      "请到绿联 NAS 的「访问令牌」页面新建令牌并勾选对应权限节点（如 存储 storage / 任务管理器 taskmgr / 控制面板 ctl / 应用中心 app），" +
      "然后在本机执行：unc auth login --token <新令牌>。原始信息：" +
      firstLine(detail);
  } else if (/target application is not available/i.test(detail)) {
    msg = `NAS 上的对应应用未安装、未运行或未开放权限：${firstLine(detail)}`;
  } else if (/NotFound|no such file or directory/i.test(detail)) {
    msg = `路径或对象不存在：${firstLine(detail)}`;
  }

  const err = new Error(msg);
  err.scopeDenied = scopeDenied;
  err.data = data;
  return err;
}

/**
 * 运行 `unc ... --format json` 并返回解析后的 JSON。
 */
function runUnc(args, opts = {}) {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, input } = opts;
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(UNC_BIN)) {
      reject(
        new Error(
          `未找到绿联 unc CLI（${UNC_BIN}）。请先安装 unc 并登录：unc auth login --token <访问令牌>`
        )
      );
      return;
    }
    const child = spawn(UNC_BIN, [...args, "--format", "json"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env
    });
    let out = "";
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`unc ${args.slice(0, 3).join(" ")} 超时（${Math.round(timeoutMs / 1000)}s）`));
        return;
      }
      const text = out.trim();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        const i = text.indexOf("{");
        const j = text.lastIndexOf("}");
        if (i >= 0 && j > i) {
          try {
            data = JSON.parse(text.slice(i, j + 1));
          } catch {
            /* ignore */
          }
        }
      }
      if (data) {
        if (data.success === false) {
          reject(makeUncError(data, err));
          return;
        }
        resolve(data);
        return;
      }
      reject(
        new Error(
          `unc 执行失败（exit ${code}）：${(err || text || "无输出").trim().slice(0, 800)}`
        )
      );
    });
    if (input !== undefined) child.stdin.end(String(input));
    else child.stdin.end();
  });
}

function isScopeDenied(err) {
  return Boolean(err && (err.scopeDenied || /权限不足|scope_denied|token does not grant/i.test(err.message || "")));
}

// ---------------------------------------------------------------------------
// 路径 / 共享目录工具
// ---------------------------------------------------------------------------

let sharesCache = null;

async function getShares(force = false) {
  if (!force && sharesCache && Date.now() - sharesCache.at < 60000) return sharesCache.files;
  const r = await runUnc(["file", "ls-root", "--root", "shared", "--limit", "500"]);
  const files = r?.data?.data?.file_list?.files ?? [];
  sharesCache = { at: Date.now(), files };
  return files;
}

/**
 * 把 /ObsidianVault/a.md 这种「共享名简写」解析为 /volume1/ObsidianVault/a.md。
 * 已经是 /volume1/...、/home/... 等真实路径则原样返回。
 */
async function resolvePath(p) {
  if (p === undefined || p === null || String(p).trim() === "") throw new Error("path 不能为空");
  const raw = String(p).trim();
  if (!raw.startsWith("/")) {
    throw new Error("NAS 路径必须以 / 开头，例如 /volume1/ObsidianVault 或 /ObsidianVault");
  }
  if (/^\/(volume\d+|home|mnt|media|net|usb|var|tmp)\b/i.test(raw)) {
    return raw.replace(/\/+$/, "") || "/";
  }
  let shares;
  try {
    shares = await getShares();
  } catch {
    return raw;
  }
  const seg = raw.slice(1).split("/")[0];
  const share =
    shares.find((s) => s.name === seg) ||
    shares.find((s) => (s.name || "").toLowerCase() === seg.toLowerCase());
  if (!share) return raw;
  const rest = raw.slice(1 + seg.length).replace(/^\/+/, "");
  return rest ? `${share.path}/${rest}` : share.path;
}

function normalizeEntry(e) {
  const out = {
    name: e?.name ?? "",
    path: e?.path ?? "",
    size: Number(e?.size ?? 0),
    isDir: e?.type === "FILE_TYPE_DIR"
  };
  if (e?.mtime) out.mtime = Number(e.mtime);
  if (e?.ctime) out.ctime = Number(e.ctime);
  return out;
}

// ---------------------------------------------------------------------------
// Docker 辅助
// ---------------------------------------------------------------------------

function mapContainer(c) {
  const rawStatus = String(c?.status ?? "");
  return {
    id: c?.container_id ?? "",
    name: c?.name ?? "",
    image: [c?.image_name, c?.version].filter(Boolean).join(":") || c?.image_id || "",
    status: rawStatus.replace(/^CONTAINER_DETAIL_STATUS_/i, "").toLowerCase(),
    rawStatus,
    project: c?.project_name || undefined,
    application: c?.application || undefined,
    cpuPercent: c?.cpu_used_percent,
    memUsed: c?.mem_used,
    ports: (c?.port_mappings || []).map((p) => ({
      hostIp: p?.host_ip || "0.0.0.0",
      hostPort: p?.host_port,
      containerPort: p?.container_port,
      protocol: p?.protocol
    })),
    createdAt: c?.create_at
  };
}

async function listRawContainers() {
  const r = await runUnc(["docker", "ps"]);
  return r?.data?.result ?? [];
}

async function resolveContainer(ref) {
  const want = String(ref ?? "").trim();
  if (!want) throw new Error("containerId 不能为空");
  const list = await listRawContainers();
  const exact = list.find((c) => c.container_id === want || c.name === want);
  if (exact) return exact;
  const byPrefix = list.find((c) => (c.container_id || "").startsWith(want));
  if (byPrefix) return byPrefix;
  const lower = want.toLowerCase();
  const byName = list.find((c) => (c.name || "").toLowerCase() === lower);
  if (byName) return byName;
  const fuzzy = list.find((c) => (c.name || "").toLowerCase().includes(lower));
  if (fuzzy) return fuzzy;
  throw new Error(`找不到容器「${want}」。可用容器：${list.map((c) => c.name).join("、") || "（无）"}`);
}

// ---------------------------------------------------------------------------
// 工具实现
// ---------------------------------------------------------------------------

const TOOLS = [];

function tool(name, def, handler) {
  TOOLS.push({ name, ...def, handler });
}

// ---- 文件 ----

tool(
  "nas_list_dir",
  {
    title: "浏览 NAS 目录",
    description:
      "列出绿联 NAS 上某个目录的内容，返回文件名、路径、大小、是否目录、修改时间。路径支持 /volume1/ObsidianVault（完整路径）或 /ObsidianVault（共享名简写，会自动解析）。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "NAS 目录路径，例如 /volume1/ObsidianVault 或 /ObsidianVault" },
        limit: { type: "integer", minimum: 1, maximum: 2000, description: "最多返回条目，默认 500" }
      },
      required: ["path"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  async ({ path: p, limit = 500 }) => {
    const target = await resolvePath(p);
    const r = await runUnc([
      "file",
      "ls",
      target,
      "--limit",
      String(limit),
      "--stream-timeout",
      "120"
    ]);
    const items = r?.items ?? [];
    const item = items.find((i) => i.path === target) || items[0];
    if (item && item.success === false) throw new Error(String(item.error || "列出目录失败"));
    const entries = (item?.entries ?? []).map(normalizeEntry);
    return { path: target, count: entries.length, entries };
  }
);

tool(
  "nas_find_files",
  {
    title: "查找 NAS 文件",
    description:
      "在 NAS 上递归查找文件名匹配的文件/目录。pattern 支持 glob（如 *.jpg）或正则表达式（如 \\.(jpg|png)$）。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "起始目录，例如 /volume1/ObsidianVault（不能是 /volume1 这类卷根）" },
        pattern: { type: "string", description: "文件名匹配：glob（*.jpg）或正则（\\.(jpg|png)$）" },
        maxDepth: { type: "integer", minimum: 1, maximum: 10, description: "最大递归深度，默认 3" },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "最多返回条数，默认 200" }
      },
      required: ["path", "pattern"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  async ({ path: rootPath, pattern, maxDepth = 3, limit = 200 }) => {
    const root = await resolvePath(rootPath);
    const pat = String(pattern ?? "").trim();
    if (!pat) throw new Error("pattern 不能为空");
    const globLike = /[*?]/.test(pat) && !/[\\^$()[\]{}|+.]/.test(pat);
    let regex = null;
    let nameGlob = pat;
    if (!globLike) {
      try {
        regex = new RegExp(pat);
        nameGlob = "*";
      } catch {
        regex = null; // 非法正则时按 glob 原样透传
      }
    }
    const args = [
      "file",
      "find",
      root,
      "--name",
      nameGlob,
      "--maxdepth",
      String(maxDepth),
      "--limit",
      String(regex ? Math.max(limit * 5, 1000) : limit),
      "--stream-timeout",
      "180"
    ];
    const r = await runUnc(args);
    let entries = (r?.entries ?? []).map(normalizeEntry);
    if (regex) entries = entries.filter((e) => regex.test(e.name)).slice(0, limit);
    return { path: root, pattern: pat, count: entries.length, entries };
  }
);

tool(
  "nas_mkdir",
  {
    title: "创建 NAS 目录",
    description: "在 NAS 上新建目录（会自动补全缺失的父目录）。path 需要是完整的目录路径。",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "目标目录完整路径，例如 /volume1/ObsidianVault/notes/2026" } },
      required: ["path"],
      additionalProperties: false
    },
    annotations: { destructiveHint: false }
  },
  async ({ path: p }) => {
    const target = await resolvePath(p);
    await runUnc(["file", "mkdir", target, "--parents", "--yes"]);
    return { ok: true, created: target };
  }
);

tool(
  "nas_rename",
  {
    title: "重命名 NAS 文件",
    description: "重命名 NAS 上的文件或目录（同一目录内）。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "目标完整路径" },
        newName: { type: "string", description: "新的文件名（不含路径）" }
      },
      required: ["path", "newName"],
      additionalProperties: false
    },
    annotations: { destructiveHint: true }
  },
  async ({ path: p, newName }) => {
    const name = String(newName ?? "").trim();
    if (!name) throw new Error("newName 不能为空");
    if (name.includes("/")) throw new Error("newName 只能是文件名，不能包含路径分隔符 /");
    const target = await resolvePath(p);
    await runUnc(["file", "mv", target, name, "--yes"]);
    return { ok: true, renamed: target, to: name };
  }
);

tool(
  "nas_move",
  {
    title: "移动 NAS 文件",
    description: "把一个或多个文件/目录移动到目标目录（跨目录）。",
    inputSchema: {
      type: "object",
      properties: {
        sources: { type: "array", items: { type: "string" }, minItems: 1, description: "源完整路径列表" },
        targetDir: { type: "string", description: "目标目录，例如 /volume1/archive/2026" }
      },
      required: ["sources", "targetDir"],
      additionalProperties: false
    },
    annotations: { destructiveHint: true }
  },
  async ({ sources, targetDir }) => {
    if (!Array.isArray(sources) || sources.length === 0) throw new Error("sources 不能为空");
    const dst = await resolvePath(targetDir);
    const moved = [];
    for (const s of sources) {
      const src = await resolvePath(s);
      await runUnc(["file", "mv", src, dst, "--yes"]);
      moved.push(src);
    }
    return { ok: true, moved, to: dst };
  }
);

tool(
  "nas_copy",
  {
    title: "复制 NAS 文件",
    description: "把一个或多个文件/目录复制到目标目录。",
    inputSchema: {
      type: "object",
      properties: {
        sources: { type: "array", items: { type: "string" }, minItems: 1, description: "源完整路径列表" },
        targetDir: { type: "string", description: "目标目录" }
      },
      required: ["sources", "targetDir"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false }
  },
  async ({ sources, targetDir }) => {
    if (!Array.isArray(sources) || sources.length === 0) throw new Error("sources 不能为空");
    const dst = await resolvePath(targetDir);
    const copied = [];
    for (const s of sources) {
      const src = await resolvePath(s);
      await runUnc(["file", "cp", src, dst, "--yes"]);
      copied.push(src);
    }
    return { ok: true, copied, to: dst };
  }
);

tool(
  "nas_delete",
  {
    title: "删除 NAS 文件",
    description:
      "删除文件或目录。默认进回收站（permanent=false 可恢复），permanent=true 直接彻底删除。",
    inputSchema: {
      type: "object",
      properties: {
        paths: { type: "array", items: { type: "string" }, minItems: 1, description: "要删除的完整路径列表" },
        permanent: { type: "boolean", description: "true 表示不经过回收站直接删除" }
      },
      required: ["paths"],
      additionalProperties: false
    },
    annotations: { destructiveHint: true }
  },
  async ({ paths, permanent = false }) => {
    if (!Array.isArray(paths) || paths.length === 0) throw new Error("paths 不能为空");
    const targets = [];
    for (const p of paths) targets.push(await resolvePath(p));
    const args = ["file", "rm", ...targets, "--yes"];
    if (permanent) args.push("--permanent");
    const r = await runUnc(args);
    return { ok: true, deleted: targets, permanent, result: r?.items ?? r?.data ?? r };
  }
);

tool(
  "nas_volumes",
  {
    title: "列出 NAS 存储卷",
    description: "列出 NAS 的存储卷及其容量占用（需要访问令牌带 storage 权限节点）。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true }
  },
  async () => {
    try {
      const r = await runUnc(["storage", "volume", "ls"]);
      return r?.data ?? r;
    } catch (e) {
      if (isScopeDenied(e)) {
        const shares = await getShares(true).catch(() => []);
        return {
          volumes: [],
          shares: shares.map((f) => ({ name: f.name, path: f.path })),
          note:
            "当前访问令牌没有 storage（存储）权限节点，读不到卷容量；已回退返回可见共享文件夹。请在 NAS 重新创建带「存储」权限的访问令牌后，执行 unc auth login --token <新令牌>。"
        };
      }
      throw e;
    }
  }
);

tool(
  "nas_read_file",
  {
    title: "读取 NAS 文本文件",
    description: "读取 NAS 上某个文本文件的内容（默认最多 1MB）。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "文件路径，例如 /volume1/ObsidianVault/AGENTS.md 或 /ObsidianVault/AGENTS.md" },
        maxBytes: { type: "integer", minimum: 1, maximum: 5000000, description: "最多读取字节数，默认 1MB" }
      },
      required: ["path"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  async ({ path: p, maxBytes = 1048576 }) => {
    const target = await resolvePath(p);
    const r = await runUnc(["file", "cat", target, "--length", String(maxBytes)]);
    const item = (r?.items ?? [])[0];
    if (!item || item.success === false) throw new Error(item?.error || "读取文件失败");
    const b64 = item?.data?.data ?? "";
    const buf = Buffer.from(b64, "base64");
    return {
      path: target,
      bytes: buf.length,
      truncated: buf.length >= maxBytes,
      content: buf.toString("utf8")
    };
  }
);

tool(
  "nas_write_file",
  {
    title: "写入 NAS 文本文件",
    description: "把文本写入 NAS 上的文件（覆盖写，会自动创建父目录）。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "文件路径，例如 /volume1/ObsidianVault/notes/a.md" },
        content: { type: "string", description: "要写入的文本内容" }
      },
      required: ["path", "content"],
      additionalProperties: false
    },
    annotations: { destructiveHint: true }
  },
  async ({ path: p, content }) => {
    const target = await resolvePath(p);
    const text = String(content ?? "");
    const slash = target.lastIndexOf("/");
    if (slash > 0) {
      const dir = target.slice(0, slash);
      await runUnc(["file", "mkdir", dir, "--parents", "--yes"]).catch(() => {});
    }
    const tmp = path.join(os.tmpdir(), `ugreen-nas-mcp-${process.pid}-${Date.now()}.tmp`);
    await fs.promises.writeFile(tmp, text, "utf8");
    try {
      try {
        await runUnc(["file", "tee", target, "--from-file", tmp, "--yes"]);
      } catch (e) {
        // WriteFile 只能写已存在的文件；不存在时先 touch 创建空文件再写
        if (/Path does not exist/i.test(String(e?.message ?? e))) {
          await runUnc(["file", "touch", target]);
          await runUnc(["file", "tee", target, "--from-file", tmp, "--yes"]);
        } else {
          throw e;
        }
      }
    } finally {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
    }
    return { ok: true, written: target, bytes: Buffer.byteLength(text) };
  }
);

// ---- Docker ----

tool(
  "nas_docker_overview",
  {
    title: "Docker 总览",
    description: "查看 NAS Docker 概况：容器数（运行/停止）、镜像数、Compose 项目数与 App Center 应用资源占用。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true }
  },
  async () => {
    const [ps, images, stats, compose] = await Promise.all([
      runUnc(["docker", "ps"]),
      runUnc(["docker", "images"]).catch(() => ({ data: { result: [] } })),
      runUnc(["docker", "stats"]).catch(() => ({ data: { usages: {} } })),
      runUnc(["docker", "compose", "ls"]).catch(() => ({ data: { projects: [] } }))
    ]);
    const containers = ps?.data?.result ?? [];
    const running = containers.filter((c) => /RUNNING/i.test(c?.status || "")).length;
    const imageList = images?.data?.result ?? [];
    const projects = compose?.data?.projects ?? [];
    return {
      containers: { total: containers.length, running, stopped: containers.length - running },
      images: { total: imageList.length },
      composeProjects: {
        total: projects.length,
        running: projects.filter((p) => /RUNNING/i.test(p?.status || "")).length
      },
      appUsage: stats?.data?.usages ?? {}
    };
  }
);

tool(
  "nas_docker_containers",
  {
    title: "列出 Docker 容器",
    description: "列出 NAS 上的 Docker 容器（名称、镜像、状态、CPU/内存、端口等）。",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "integer", minimum: 1, description: "页码，默认 1" },
        pageSize: { type: "integer", minimum: 1, maximum: 200, description: "每页数量，默认 100" }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  async ({ page = 1, pageSize = 100 }) => {
    const r = await runUnc([
      "docker",
      "ps",
      "--page",
      String(page),
      "--page-size",
      String(pageSize)
    ]);
    const list = r?.data?.result ?? [];
    return { page, pageSize, count: list.length, containers: list.map(mapContainer) };
  }
);

tool(
  "nas_docker_container",
  {
    title: "查看容器详情",
    description: "按容器 ID 或容器名查看单个 Docker 容器的配置信息（镜像、状态、端口、CPU/内存等）。",
    inputSchema: {
      type: "object",
      properties: { containerId: { type: "string", description: "容器 ID 或容器名" } },
      required: ["containerId"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  async ({ containerId }) => {
    const c = await resolveContainer(containerId);
    return mapContainer(c);
  }
);

tool(
  "nas_docker_logs",
  {
    title: "查看容器日志",
    description: "获取指定 Docker 容器最近的日志，用于排障。",
    inputSchema: {
      type: "object",
      properties: {
        containerId: { type: "string", description: "容器 ID 或容器名" },
        tail: { type: "integer", minimum: 1, maximum: 5000, description: "取最近多少行，默认 200" }
      },
      required: ["containerId"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  async ({ containerId, tail = 200 }) => {
    const c = await resolveContainer(containerId);
    const r = await runUnc(["docker", "logs", c.container_id]);
    const logs = String(r?.data?.logs ?? "");
    const all = logs.split(/\r?\n/).filter((l) => l.trim() !== "");
    const lines = tail > 0 ? all.slice(-tail) : all;
    return {
      container: { id: c.container_id, name: c.name },
      lines,
      total: all.length,
      truncated: all.length > lines.length,
      note: "unc 每次只返回容器最近 200 条日志"
    };
  }
);

tool(
  "nas_docker_action",
  {
    title: "操作 Docker 容器",
    description: "启动 / 停止 / 重启某个 Docker 容器。kill 会按 stop 处理（unc 不提供强制 kill）。",
    inputSchema: {
      type: "object",
      properties: {
        containerId: { type: "string", description: "容器 ID 或容器名" },
        action: { type: "string", enum: ["start", "stop", "restart", "kill"], description: "要执行的动作" }
      },
      required: ["containerId", "action"],
      additionalProperties: false
    },
    annotations: { destructiveHint: true }
  },
  async ({ containerId, action }) => {
    const c = await resolveContainer(containerId);
    const executed = action === "kill" ? "stop" : action;
    if (!["start", "stop", "restart"].includes(executed)) {
      throw new Error("action 仅支持 start / stop / restart / kill");
    }
    await runUnc(["docker", executed, c.container_id, "--yes"]);
    return { ok: true, containerId: c.container_id, name: c.name, action, executed };
  }
);

// ---- 系统 / 存储 ----

tool(
  "nas_system_info",
  {
    title: "NAS 系统信息",
    description:
      "查看 NAS 机型、系统版本与当前负载（CPU/内存/风扇/网络等）。需要访问令牌带 Task Manager / Control Panel 权限节点。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true }
  },
  async () => {
    const [identity, overview] = await Promise.all([
      runUnc(["ctl", "os", "identity"]).then((r) => ({ ok: true, r })).catch((e) => ({ ok: false, e })),
      runUnc(["taskmgr", "overview"]).then((r) => ({ ok: true, r })).catch((e) => ({ ok: false, e }))
    ]);
    if (!identity.ok && !overview.ok) throw overview.e;
    const out = {};
    if (identity.ok) out.identity = identity.r?.data ?? identity.r;
    else out.identityError = identity.e.message;
    if (overview.ok) out.overview = overview.r?.data ?? overview.r;
    else out.overviewError = overview.e.message;
    return out;
  }
);

tool(
  "nas_storage_disks",
  {
    title: "硬盘与存储池状态",
    description:
      "查看 NAS 的物理硬盘、存储池与卷状态，用于硬盘健康巡检。需要访问令牌带 storage（存储）权限节点。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true }
  },
  async () => {
    const [disks, pools, volumes] = await Promise.all([
      runUnc(["storage", "disk", "ls"]).then((r) => ({ ok: true, r })).catch((e) => ({ ok: false, e })),
      runUnc(["storage", "pool", "ls"]).then((r) => ({ ok: true, r })).catch((e) => ({ ok: false, e })),
      runUnc(["storage", "volume", "ls"]).then((r) => ({ ok: true, r })).catch((e) => ({ ok: false, e }))
    ]);
    if (!disks.ok && !pools.ok && !volumes.ok) throw disks.e;
    const out = {};
    if (disks.ok) out.disks = disks.r?.data ?? disks.r;
    if (pools.ok) out.pools = pools.r?.data ?? pools.r;
    if (volumes.ok) out.volumes = volumes.r?.data ?? volumes.r;
    const errors = [disks, pools, volumes].filter((x) => !x.ok).map((x) => x.e.message);
    if (errors.length) out.errors = errors;
    return out;
  }
);

tool(
  "nas_disk_smart",
  {
    title: "硬盘 SMART 信息",
    description:
      "查看硬盘的 SMART 健康数据（通电时间、坏道、重分配扇区等）。需要访问令牌带 storage（存储）权限节点。",
    inputSchema: {
      type: "object",
      properties: {
        disk: { type: "string", description: "硬盘标识，例如 sda 或 /dev/sda" }
      },
      required: ["disk"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  async ({ disk }) => {
    const r = await runUnc(["storage", "disk", "smart", "--yes"]);
    const data = r?.data ?? r;
    const clean = String(disk ?? "").trim().replace(/^\/dev\//, "");
    if (clean) {
      const arr = Array.isArray(data)
        ? data
        : Array.isArray(data?.disks)
          ? data.disks
          : Array.isArray(data?.list)
            ? data.list
            : null;
      if (arr) {
        const hit = arr.find((d) => JSON.stringify(d).includes(clean));
        if (hit) return hit;
      }
    }
    return data;
  }
);

tool(
  "nas_users",
  {
    title: "NAS 用户列表",
    description: "查看 NAS 上的用户账号（用户名、邮箱、用户组等）。需要访问令牌带 Control Panel 权限节点。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true }
  },
  async () => {
    const r = await runUnc(["ctl", "user", "ls"]);
    return r?.data ?? r;
  }
);

tool(
  "nas_shares",
  {
    title: "共享文件夹列表",
    description: "查看 NAS 的共享文件夹（SMB 共享）及其路径。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true }
  },
  async () => {
    const shares = await getShares(true);
    return {
      total: shares.length,
      shares: shares.map((f) => ({
        name: f.name,
        path: f.path,
        size: Number(f.size ?? 0),
        isDir: Number(f.file_type ?? 0) === 1,
        mtime: f.mtime ? Number(f.mtime) : undefined,
        owner: f.owner || undefined,
        topPath: f.top_path || undefined
      }))
    };
  }
);

tool(
  "nas_logs",
  {
    title: "系统日志",
    description: "查询 NAS 系统日志。绿联开放通道（unc）目前不提供系统日志接口，本工具会返回说明；容器日志请用 nas_docker_logs。",
    inputSchema: {
      type: "object",
      properties: {
        module: { type: "string", description: "模块名，如 login / disk / docker" },
        level: { type: "string", description: "日志级别" },
        keyword: { type: "string", description: "关键字过滤" },
        size: { type: "integer", minimum: 1, maximum: 500, description: "返回条数，默认 50" }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  async () => ({
    supported: false,
    message:
      "绿联开放通道（unc）当前没有提供 NAS 系统日志接口，无法查询系统日志。可用 nas_docker_logs 查看容器日志，或用 nas_health_check 做连接/健康巡检。"
  })
);

tool(
  "nas_health_check",
  {
    title: "NAS 健康巡检",
    description:
      "一次性巡检 NAS：unc 连接健康（doctor）、Docker 容器状态、系统负载、硬盘/存储状态，输出体检结论。需要令牌带相应权限节点才能看到对应项。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true }
  },
  async () => {
    const settle = (p) => p.then((r) => ({ ok: true, r })).catch((e) => ({ ok: false, e }));
    const [doctor, ps, overview, smart, volumes] = await Promise.all([
      settle(runUnc(["doctor"], { timeoutMs: 90000 })),
      settle(runUnc(["docker", "ps"])),
      settle(runUnc(["taskmgr", "overview"])),
      settle(runUnc(["storage", "disk", "smart", "--yes"])),
      settle(runUnc(["storage", "volume", "ls"]))
    ]);

    const out = {};
    const issues = [];
    if (doctor.ok) {
      out.doctor = {
        overall: doctor.r?.overall_status,
        summary: doctor.r?.summary,
        checks: (doctor.r?.checks ?? []).map((c) => ({
          name: c.name,
          status: c.status,
          message: c.message
        }))
      };
      if (doctor.r?.overall_status && doctor.r.overall_status !== "ok") {
        issues.push(`unc doctor: ${doctor.r.overall_status}`);
      }
    } else {
      issues.push(`unc doctor 失败：${doctor.e.message}`);
      out.doctorError = doctor.e.message;
    }

    if (ps.ok) {
      const list = ps.r?.data?.result ?? [];
      const running = list.filter((c) => /RUNNING/i.test(c?.status || "")).length;
      out.docker = { total: list.length, running, stopped: list.length - running };
    } else {
      issues.push(`Docker 查询失败：${ps.e.message}`);
      out.dockerError = ps.e.message;
    }

    if (overview.ok) out.system = overview.r?.data ?? overview.r;
    else out.systemError = overview.e.message;

    if (smart.ok) out.storageSmart = smart.r?.data ?? smart.r;
    else out.storageSmartError = smart.e.message;

    if (volumes.ok) out.volumes = volumes.r?.data ?? volumes.r;
    else out.volumesError = volumes.e.message;

    out.ok = issues.length === 0;
    out.issues = issues;
    return out;
  }
);

// ---------------------------------------------------------------------------
// MCP stdio（newline-delimited JSON-RPC 2.0）
// ---------------------------------------------------------------------------

const INSTRUCTIONS =
  "绿联 NAS 通用 MCP（unc 开放通道）。文件路径优先写 /volume1/<共享名>/...，也支持 /<共享名>/... 简写。" +
  "修改或删除前请先向用户确认；删除默认进回收站（permanent=false）。" +
  "若某工具报「访问令牌权限不足」，说明当前访问令牌没有勾选对应权限节点。";

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function callTool(name, args) {
  const found = TOOLS.find((t) => t.name === name);
  if (!found) {
    return { content: [{ type: "text", text: `未知工具：${name}` }], isError: true };
  }
  try {
    const payload = await found.handler(args ?? {});
    return {
      content: [
        { type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2) }
      ]
    };
  } catch (e) {
    return {
      content: [{ type: "text", text: `执行失败：${e?.message ?? String(e)}` }],
      isError: true
    };
  }
}

async function dispatch(method, params) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: params?.protocolVersion || "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "ugreen-nas-mcp", version: VERSION },
        instructions: INSTRUCTIONS
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS.map(({ handler, ...rest }) => rest) };
    case "tools/call":
      return callTool(params?.name, params?.arguments);
    case "resources/list":
      return { resources: [] };
    case "prompts/list":
      return { prompts: [] };
    default: {
      const err = new Error(`Method not found: ${method}`);
      err.rpcCode = -32601;
      throw err;
    }
  }
}

async function handleLine(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (!msg || typeof msg !== "object") return;
  // 不响应客户端发来的 response / notification
  if (msg.method === undefined || msg.id === undefined) return;
  try {
    const result = await dispatch(msg.method, msg.params || {});
    send({ jsonrpc: "2.0", id: msg.id, result });
  } catch (e) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: e?.rpcCode ?? -32603, message: e?.message ?? String(e) } });
  }
}

function main() {
  process.stdin.setEncoding("utf8");
  let buffer = "";
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) void handleLine(line);
    }
  });
  process.stdin.on("end", () => process.exit(0));
  process.stderr.write(`[ugreen-nas-mcp] 已启动（v${VERSION}，unc 通道），等待客户端连接\n`);
}

main();
