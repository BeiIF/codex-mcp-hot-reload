import { spawn } from 'node:child_process';
import { existsSync, statSync, watch } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const VERSION = '0.1.0';
const logEnabled = process.env.MCP_SUPERVISOR_LOG === '1';
const debounceMs = boundedNumber(process.env.MCP_RELOAD_DEBOUNCE_MS, 400, 25, 30000);
const retryMs = boundedNumber(process.env.MCP_RELOAD_RETRY_MS, 250, 50, 30000);

let child = null;
let workerReady = false;
let initialized = false;
let stopping = false;
let reloading = false;
let reloadPending = false;
let reloadTimer = null;
let workerGeneration = 0;
let parentInitializeRequest = null;
let lastInitializeParams = null;
let queuedMessages = [];
let childLineBuffer = '';
const internalRequests = new Map();
const inFlight = new Map();
const watchers = [];

function boundedNumber(value, fallback, min, max) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function log(message) {
  if (logEnabled) process.stderr.write(`[mcp-supervisor] ${message}\n`);
}

function idKey(id) {
  return `${typeof id}:${JSON.stringify(id)}`;
}

function writeJson(stream, message) {
  if (!stream || stream.destroyed) return false;
  stream.write(`${JSON.stringify(message)}\n`);
  return true;
}

function sendParent(message) {
  return writeJson(process.stdout, message);
}

function sendWorker(message) {
  return writeJson(child?.stdin, message);
}

function jsonArgs(value) {
  if (value === undefined) return null;
  const parsed = JSON.parse(value);
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new Error('MCP_WORKER_ARGS_JSON must be a JSON array of strings');
  }
  return parsed;
}

function resolveFromCwd(value) {
  return path.isAbsolute(value) ? value : path.resolve(process.cwd(), value);
}

function workerConfig() {
  const command = process.env.MCP_WORKER_COMMAND || process.execPath;
  let args = jsonArgs(process.env.MCP_WORKER_ARGS_JSON);
  if (args === null) {
    const entry = process.env.MCP_WORKER_ENTRY;
    if (!entry) {
      throw new Error('Set MCP_WORKER_ARGS_JSON or MCP_WORKER_ENTRY before starting the supervisor');
    }
    args = [resolveFromCwd(entry)];
  }
  const cwd = resolveFromCwd(process.env.MCP_WORKER_CWD || process.cwd());
  return { command, args, cwd };
}

function startWorker(reinitialize) {
  const config = workerConfig();
  const generation = ++workerGeneration;
  const proc = spawn(config.command, config.args, {
    cwd: config.cwd,
    env: { ...process.env, MCP_SUPERVISOR_WORKER: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child = proc;
  workerReady = false;
  childLineBuffer = '';
  log(`worker generation ${generation} started: ${config.command}`);

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => consumeWorkerStdout(proc, chunk));
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    if (logEnabled) process.stderr.write(`[mcp-worker] ${chunk}`);
  });
  proc.on('error', (error) => {
    log(`worker error: ${error.message}`);
  });
  proc.on('close', (code, signal) => {
    if (child !== proc || stopping) return;
    child = null;
    workerReady = false;
    if (reloading) reloading = false;
    for (const [key, pending] of internalRequests) {
      internalRequests.delete(key);
      log(`internal request ${pending.method} ended with worker exit`);
    }
    const message = {
      jsonrpc: '2.0',
      error: { code: -32098, message: `MCP worker exited (${code ?? 'null'}${signal ? `, ${signal}` : ''})` },
    };
    for (const [key, request] of inFlight) {
      inFlight.delete(key);
      sendParent({ ...message, id: request.id });
    }
    if (initialized) {
      reloadPending = true;
      scheduleReload(0);
    } else if (parentInitializeRequest) {
      scheduleWorkerRetry();
    }
  });

  proc.once('spawn', () => {
    if (child !== proc || stopping) return;
    if (reinitialize) {
      const requestId = `mcp-supervisor-${generation}`;
      internalRequests.set(idKey(requestId), { method: 'initialize', reinitialize: true });
      sendWorker({
        jsonrpc: '2.0',
        id: requestId,
        method: 'initialize',
        params: lastInitializeParams || {},
      });
      return;
    }
    if (parentInitializeRequest) {
      sendWorker(parentInitializeRequest);
      parentInitializeRequest = null;
    }
  });
  return proc;
}

function consumeWorkerStdout(proc, chunk) {
  if (child !== proc || stopping) return;
  childLineBuffer += chunk;
  let newline;
  while ((newline = childLineBuffer.indexOf('\n')) >= 0) {
    const line = childLineBuffer.slice(0, newline).replace(/\r$/, '');
    childLineBuffer = childLineBuffer.slice(newline + 1);
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      log('ignored non-JSON worker stdout line');
      continue;
    }
    handleWorkerMessage(message);
  }
}

function handleWorkerMessage(message) {
  if (message && Object.prototype.hasOwnProperty.call(message, 'id')) {
    const internal = internalRequests.get(idKey(message.id));
    if (internal) {
      internalRequests.delete(idKey(message.id));
      if (internal.reinitialize) {
        if (message.error) {
          log(`worker reinitialize failed: ${message.error.message || 'unknown error'}`);
          void restartAfterFailure();
          return;
        }
        workerReady = true;
        reloading = false;
        sendWorker({ jsonrpc: '2.0', method: 'notifications/initialized' });
        sendParent({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
        flushQueuedMessages();
        if (reloadPending) scheduleReload(0);
      }
      return;
    }
    const request = inFlight.get(idKey(message.id));
    if (request) {
      inFlight.delete(idKey(message.id));
      if (request.method === 'initialize' && !message.error) {
        initialized = true;
        workerReady = true;
      }
    }
  }
  sendParent(message);
  if (workerReady) flushQueuedMessages();
}

function queueMessage(message) {
  queuedMessages.push(message);
}

function flushQueuedMessages() {
  if (!workerReady || !child) return;
  const pending = queuedMessages;
  queuedMessages = [];
  for (const message of pending) forwardToWorker(message);
}

function forwardToWorker(message) {
  if (!child || !workerReady) {
    queueMessage(message);
    return;
  }
  if (message.id !== undefined && message.method) {
    inFlight.set(idKey(message.id), { id: message.id, method: message.method });
  }
  sendWorker(message);
}

function handleParentMessage(message) {
  if (!message || typeof message !== 'object') return;
  if (message.method === 'initialize' && message.id !== undefined) {
    if (!initialized) {
      lastInitializeParams = message.params || {};
      parentInitializeRequest = message;
      if (!child) startWorker(false);
      else if (child.stdin && !child.stdin.destroyed) {
        sendWorker(parentInitializeRequest);
        parentInitializeRequest = null;
      }
      inFlight.set(idKey(message.id), { id: message.id, method: message.method });
    }
    return;
  }
  if (!workerReady) {
    queueMessage(message);
    return;
  }
  forwardToWorker(message);
}

function watchPaths() {
  const configured = (process.env.MCP_WATCH_PATHS || '')
    .split(';')
    .map((item) => item.trim())
    .filter(Boolean)
    .map(resolveFromCwd);
  if (configured.length === 0) {
    log('no MCP_WATCH_PATHS configured; automatic reload is disabled');
    return;
  }
  for (const target of configured) {
    if (!existsSync(target)) {
      log(`watch path does not exist: ${target}`);
      continue;
    }
    try {
      const watcher = watch(target, { recursive: statSync(target).isDirectory() }, () => scheduleReload());
      watcher.on('error', (error) => log(`watch error for ${target}: ${error.message}`));
      watchers.push(watcher);
    } catch (error) {
      log(`watch failed for ${target}: ${error.message}`);
    }
  }
}

function scheduleWorkerRetry() {
  if (stopping || reloadTimer) return;
  reloadTimer = setTimeout(() => {
    reloadTimer = null;
    if (!child && parentInitializeRequest) startWorker(false);
  }, retryMs);
}

function scheduleReload(delay = debounceMs) {
  if (stopping) return;
  reloadPending = true;
  if (reloadTimer) clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    reloadTimer = null;
    tryReload();
  }, delay);
}

async function tryReload() {
  if (stopping || !reloadPending) return;
  if (!initialized || !workerReady || reloading || !child) {
    scheduleReload(retryMs);
    return;
  }
  if (inFlight.size > 0) {
    scheduleReload(retryMs);
    return;
  }
  reloadPending = false;
  reloading = true;
  const old = child;
  child = null;
  workerReady = false;
  await stopWorker(old);
  if (!stopping) startWorker(true);
}

function restartWorkerSoon() {
  if (stopping || reloading) return;
  reloadPending = true;
  scheduleReload(0);
}

async function restartAfterFailure() {
  if (stopping) return;
  reloading = false;
  const old = child;
  child = null;
  workerReady = false;
  await stopWorker(old);
  if (!stopping) {
    reloading = true;
    startWorker(true);
  }
}

function stopWorker(proc) {
  if (!proc || proc.killed) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (!proc.killed) proc.kill();
      resolve();
    }, 2000);
    proc.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
    proc.kill();
  });
}

async function shutdown() {
  if (stopping) return;
  stopping = true;
  if (reloadTimer) clearTimeout(reloadTimer);
  for (const watcher of watchers) watcher.close();
  const old = child;
  child = null;
  await stopWorker(old);
}

let parentLineBuffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  parentLineBuffer += chunk;
  let newline;
  while ((newline = parentLineBuffer.indexOf('\n')) >= 0) {
    const line = parentLineBuffer.slice(0, newline).replace(/\r$/, '');
    parentLineBuffer = parentLineBuffer.slice(newline + 1);
    if (!line.trim()) continue;
    try {
      handleParentMessage(JSON.parse(line));
    } catch (error) {
      log(`ignored invalid parent message: ${error.message}`);
    }
  }
});
process.stdin.on('end', () => { void shutdown().then(() => process.exit(0)); });
process.on('SIGINT', () => { void shutdown().then(() => process.exit(0)); });
process.on('SIGTERM', () => { void shutdown().then(() => process.exit(0)); });

workerConfig();
watchPaths();
