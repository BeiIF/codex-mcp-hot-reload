import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const pluginRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const supervisor = path.join(pluginRoot, 'scripts', 'mcp-supervisor.mjs');
const worker = path.join(pluginRoot, 'test', 'fixtures', 'worker.mjs');

function startSupervisor(versionFile, triggerFile) {
  const child = spawn(process.execPath, [supervisor], {
    cwd: pluginRoot,
    env: {
      ...process.env,
      MCP_WORKER_COMMAND: process.execPath,
      MCP_WORKER_ENTRY: worker,
      MCP_WORKER_CWD: pluginRoot,
      MCP_TEST_VERSION_FILE: versionFile,
      MCP_WATCH_PATHS: triggerFile,
      MCP_RELOAD_DEBOUNCE_MS: '50',
      MCP_RELOAD_RETRY_MS: '50',
      MCP_SUPERVISOR_LOG: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.setEncoding('utf8');
  let buffer = '';
  const messages = [];
  const waiters = [];
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      messages.push(JSON.parse(line));
      while (waiters.length) waiters.shift()();
    }
  });
  child.stderr.resume();
  return {
    child,
    send(message) { child.stdin.write(`${JSON.stringify(message)}\n`); },
    async next(predicate, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const index = messages.findIndex(predicate);
        if (index >= 0) return messages.splice(index, 1)[0];
        if (Date.now() >= deadline) throw new Error('Timed out waiting for supervisor message');
        await Promise.race([delay(25), new Promise((resolve) => waiters.push(resolve))]);
      }
    },
  };
}

test('keeps the parent stdio session while reloading an idle worker', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'mcp-supervisor-'));
  const versionFile = path.join(directory, 'version.txt');
  const triggerFile = path.join(directory, 'trigger.txt');
  await writeFile(versionFile, 'one', 'utf8');
  await writeFile(triggerFile, 'one', 'utf8');
  const harness = startSupervisor(versionFile, triggerFile);
  t.after(async () => {
    harness.child.kill();
    await rm(directory, { recursive: true, force: true });
  });

  harness.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  const initialized = await harness.next((message) => message.id === 1);
  assert.equal(initialized.result.serverInfo.name, 'fixture');
  harness.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const firstTools = await harness.next((message) => message.id === 2);
  assert.equal(firstTools.result.tools[0].name, 'fixture_one');

  await writeFile(versionFile, 'two', 'utf8');
  await writeFile(triggerFile, 'two', 'utf8');
  await harness.next((message) => message.method === 'notifications/tools/list_changed', 4000);
  harness.send({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
  const secondTools = await harness.next((message) => message.id === 3);
  assert.equal(secondTools.result.tools[0].name, 'fixture_two');
});
