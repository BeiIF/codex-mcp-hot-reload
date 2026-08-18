import { readFileSync } from 'node:fs';
import process from 'node:process';

let buffer = '';
const versionFile = process.env.MCP_TEST_VERSION_FILE;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function version() {
  return readFileSync(versionFile, 'utf8').trim();
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const request = JSON.parse(line);
    if (request.method === 'initialize') {
      send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'fixture', version: version() } } });
    } else if (request.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: request.id, result: { tools: [{ name: `fixture_${version()}`, description: 'reload fixture', inputSchema: { type: 'object' } }] } });
    } else if (request.id !== undefined) {
      send({ jsonrpc: '2.0', id: request.id, result: {} });
    }
  }
});
