/**
 * Minimal zero-dependency multi-process dev runner.
 * Spawns both the server and Vite client concurrently,
 * tags their log outputs, and handles clean shutdown.
 */
import { spawn, execSync } from 'node:child_process';
import process from 'node:process';

const isWindows = process.platform === 'win32';

function runProcess(name, commandString, prefixColor) {
  // On Windows, passing a single string with shell: true avoids CVE-2024-27980 EINVAL
  // and avoids DEP0190 warnings in Node 22/24.
  const child = spawn(commandString, {
    stdio: ['inherit', 'pipe', 'pipe'],
    shell: true,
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
    if (code !== null && code !== 0) {
      console.log(`${prefix}Process exited with code ${code}`);
    }
  });

  return child;
}

console.log('\x1b[36m%s\x1b[0m', '=== Starting LowCast Dev Environment (Server + Client) ===\n');

const serverProc = runProcess('Server', 'npm run dev --workspace=server', '\x1b[32m');
const clientProc = runProcess('Client', 'npm run dev --workspace=client', '\x1b[34m');

function killProcess(child) {
  if (!child || !child.pid) return;
  if (isWindows) {
    try {
      execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' });
    } catch {
      // Process may already have exited
    }
  } else {
    child.kill('SIGTERM');
  }
}

function cleanup() {
  console.log('\nShutting down LowCast dev processes...');
  killProcess(serverProc);
  killProcess(clientProc);
  process.exit(0);
}

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
