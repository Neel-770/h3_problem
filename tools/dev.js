/**
 * Minimal zero-dependency multi-process dev runner.
 * Spawns both the server and Vite client concurrently,
 * tags their log outputs, and handles clean shutdown.
 */
import { spawn } from 'node:child_process';
import process from 'node:process';

const isWindows = process.platform === 'win32';
const npmCmd = isWindows ? 'npm.cmd' : 'npm';

function runProcess(name, args, prefixColor) {
  // Use npm.cmd directly on Windows without shell: true to avoid DEP0190
  const child = spawn(npmCmd, args, {
    stdio: ['inherit', 'pipe', 'pipe'],
    shell: false,
  });

  const prefix = `${prefixColor}[${name}]\x1b[0m `;

  child.stdout?.on('data', (data) => {
    const lines = data.toString().split('\n');
    for (const line of lines) {
      if (line.trim().length > 0) {
        console.log(`${prefix}${line}`);
      }
    }
  });

  child.stderr?.on('data', (data) => {
    const lines = data.toString().split('\n');
    for (const line of lines) {
      if (line.trim().length > 0) {
        console.error(`${prefix}${line}`);
      }
    }
  });

  child.on('close', (code) => {
    if (code !== null) {
      console.log(`${prefix}Process exited with code ${code}`);
    }
  });

  return child;
}

console.log('\x1b[36m%s\x1b[0m', '=== Starting LowCast Dev Environment (Server + Client) ===\n');

const serverProc = runProcess('Server', ['run', 'dev', '--workspace=server'], '\x1b[32m');
const clientProc = runProcess('Client', ['run', 'dev', '--workspace=client'], '\x1b[34m');

function cleanup() {
  console.log('\nShutting down LowCast dev processes...');
  serverProc.kill();
  clientProc.kill();
  process.exit(0);
}

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
