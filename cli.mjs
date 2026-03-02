#!/usr/bin/env node

// cc-cmds — What shell commands does Claude Code run most? Bash tool analysis.
// Zero dependencies. Reads ~/.claude/projects/ session transcripts.

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { createReadStream } from 'node:fs';

const CONCURRENCY = 8;

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m',
  blue: '\x1b[34m', purple: '\x1b[35m',
};

function bar(pct, width = 20, color = C.cyan) {
  const filled = Math.round(pct * width);
  return color + '█'.repeat(filled) + C.dim + '░'.repeat(width - filled) + C.reset;
}

function categorize(cmd) {
  const first = cmd.trim().split(/\s+/)[0].toLowerCase();
  if (!first) return 'other';
  if (['ls', 'cat', 'head', 'tail', 'wc', 'echo', 'find', 'grep', 'awk', 'sed', 'sort',
       'uniq', 'tr', 'cut', 'xargs', 'sleep', 'date', 'env', 'which', 'type', 'stat',
       'df', 'du', 'ps', 'kill', 'pkill', 'uname', 'hostname', 'id', 'whoami',
       'tee', 'printf', 'test', 'true', 'false', 'read'].includes(first)) return 'shell_utils';
  if (['python', 'python3', 'pip', 'pip3'].includes(first)) return 'python';
  if (first === 'powershell.exe' || first === 'powershell') return 'powershell';
  if (first === 'git') return 'git';
  if (['npm', 'npx', 'node', 'yarn', 'pnpm', 'bun'].includes(first)) return 'npm_node';
  if (['cp', 'mv', 'rm', 'mkdir', 'rmdir', 'chmod', 'chown', 'touch', 'ln'].includes(first)) return 'file_ops';
  if (['bash', 'sh', 'zsh', './'].some(p => first.startsWith(p)) || cmd.trim().startsWith('./')) return 'bash_script';
  if (first.includes('godot')) return 'godot';
  if (first === 'gh') return 'gh_cli';
  if (['curl', 'wget'].includes(first)) return 'curl_wget';
  if (first === 'cd') return 'cd';
  return 'other';
}

function getPrefix(cmd) {
  const trimmed = cmd.trim();
  const parts = trimmed.split(/\s+/);
  let p = parts[0];
  if (p === 'cd' && parts[1]) return 'cd';
  return p.length > 30 ? p.slice(0, 30) : p;
}

async function analyzeFile(filePath) {
  let total = 0, withTimeout = 0;
  const categories = {};
  const prefixes = {};
  let sessionHasBash = false;

  const rl = createInterface({
    input: createReadStream(filePath),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line || !line.includes('"Bash"')) continue;

    let data;
    try { data = JSON.parse(line); } catch { continue; }

    const content = data?.message?.content;
    if (!Array.isArray(content)) continue;

    for (const block of content) {
      if (block?.type !== 'tool_use' || block.name !== 'Bash') continue;
      const cmd = block.input?.command || '';
      if (!cmd) continue;

      total++;
      sessionHasBash = true;
      if (block.input?.timeout != null) withTimeout++;

      const cat = categorize(cmd);
      categories[cat] = (categories[cat] || 0) + 1;

      const prefix = getPrefix(cmd);
      if (prefix && !prefix.startsWith('#')) {
        prefixes[prefix] = (prefixes[prefix] || 0) + 1;
      }
    }
  }

  return { total, withTimeout, categories, prefixes, sessionHasBash };
}

async function scan() {
  const projectsDir = join(homedir(), '.claude', 'projects');
  let projectDirs;
  try { projectDirs = await readdir(projectsDir); } catch { return null; }

  const tasks = [];
  for (const pd of projectDirs) {
    const pp = join(projectsDir, pd);
    const ps = await stat(pp).catch(() => null);
    if (!ps?.isDirectory()) continue;
    const files = await readdir(pp).catch(() => []);
    for (const f of files) {
      if (f.endsWith('.jsonl')) tasks.push(join(pp, f));
    }
    for (const f of files) {
      const sp = join(pp, f, 'subagents');
      const ss = await stat(sp).catch(() => null);
      if (!ss?.isDirectory()) continue;
      const sfs = await readdir(sp).catch(() => []);
      for (const sf of sfs) {
        if (sf.endsWith('.jsonl')) tasks.push(join(sp, sf));
      }
    }
  }

  let totalCmds = 0, totalTimeout = 0, sessionsWithBash = 0;
  const allCategories = {};
  const allPrefixes = {};

  for (let i = 0; i < tasks.length; i += CONCURRENCY) {
    const batch = tasks.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(async p => {
      const st = await stat(p).catch(() => null);
      if (!st || st.size < 100) return null;
      return analyzeFile(p).catch(() => null);
    }));

    for (const r of results) {
      if (!r || r.total === 0) continue;
      totalCmds += r.total;
      totalTimeout += r.withTimeout;
      if (r.sessionHasBash) sessionsWithBash++;
      for (const [k, v] of Object.entries(r.categories)) {
        allCategories[k] = (allCategories[k] || 0) + v;
      }
      for (const [k, v] of Object.entries(r.prefixes)) {
        allPrefixes[k] = (allPrefixes[k] || 0) + v;
      }
    }
  }

  const topPrefixes = Object.entries(allPrefixes)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([prefix, count]) => ({ prefix, count }));

  return {
    totalCmds, totalTimeout, sessionsWithBash,
    categories: allCategories, topPrefixes,
    timeoutPct: totalCmds > 0 ? totalTimeout / totalCmds * 100 : 0,
  };
}

const jsonMode = process.argv.includes('--json');

if (!jsonMode) process.stdout.write(`  ${C.dim}Scanning Bash tool calls...${C.reset}\r`);

const data = await scan();
if (!data) {
  console.error('Could not read ~/.claude/projects/');
  process.exit(1);
}

const { totalCmds, totalTimeout, sessionsWithBash, categories, topPrefixes, timeoutPct } = data;

if (jsonMode) {
  const sortedCats = Object.entries(categories)
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({ name, count, pct: +(count / totalCmds * 100).toFixed(1) }));
  console.log(JSON.stringify({
    version: '1.0.0',
    totalBashCalls: totalCmds,
    sessionsWithBash,
    withTimeout: totalTimeout,
    timeoutPct: +timeoutPct.toFixed(1),
    categories: sortedCats,
    topPrefixes,
  }, null, 2));
  process.exit(0);
}

// ── Display ──────────────────────────────────────────────────────

console.log(`\n  ${C.bold}${C.cyan}cc-cmds — Bash Command Analysis${C.reset}`);
console.log(`  ${'═'.repeat(40)}`);

console.log(`\n  ${C.bold}▸ Overview${C.reset}`);
console.log(`    Total Bash calls:   ${C.bold}${totalCmds.toLocaleString()}${C.reset}`);
console.log(`    Sessions using Bash:${C.dim}${sessionsWithBash.toLocaleString()}${C.reset}`);
console.log(`    With timeout set:   ${C.dim}${totalTimeout.toLocaleString()} (${timeoutPct.toFixed(1)}%)${C.reset}`);

// Category breakdown
console.log(`\n  ${C.bold}▸ Command categories${C.reset}`);
const catColors = {
  shell_utils: C.cyan, python: C.blue, powershell: C.purple,
  git: C.green, npm_node: C.yellow, file_ops: C.dim,
  bash_script: C.green, godot: C.purple, gh_cli: C.blue,
  curl_wget: C.cyan, cd: C.dim, other: C.dim,
};
const catLabels = {
  shell_utils: 'Shell utils  ', python: 'Python       ', powershell: 'PowerShell   ',
  git: 'Git          ', npm_node: 'npm/node     ', file_ops: 'File ops     ',
  bash_script: 'Bash scripts ', godot: 'Godot        ', gh_cli: 'gh CLI       ',
  curl_wget: 'curl/wget    ', cd: 'cd           ', other: 'Other        ',
};
const maxCat = Math.max(...Object.values(categories));
for (const [cat, count] of Object.entries(categories).sort((a, b) => b[1] - a[1])) {
  const pct = totalCmds > 0 ? count / totalCmds * 100 : 0;
  const color = catColors[cat] || C.dim;
  const label = catLabels[cat] || cat.padEnd(13);
  const b = bar(count / maxCat, 16, color);
  console.log(`    ${color}${label}${C.reset}  ${b}  ${C.dim}${pct.toFixed(1)}%  (${count.toLocaleString()})${C.reset}`);
}

// Top prefixes
console.log(`\n  ${C.bold}▸ Most used commands${C.reset}`);
const maxPfx = topPrefixes[0]?.count || 1;
for (const { prefix, count } of topPrefixes) {
  const pct = totalCmds > 0 ? count / totalCmds * 100 : 0;
  const b = bar(count / maxPfx, 16, C.yellow);
  console.log(`    ${C.yellow}${prefix.padEnd(18)}${C.reset}  ${b}  ${C.dim}${pct.toFixed(1)}%  (${count.toLocaleString()})${C.reset}`);
}

// Insights
console.log(`\n  ${C.bold}▸ Insights${C.reset}`);
const shellPct = totalCmds > 0 ? (categories.shell_utils || 0) / totalCmds * 100 : 0;
const lsCount = topPrefixes.find(p => p.prefix === 'ls')?.count || 0;
const grepCount = topPrefixes.find(p => p.prefix === 'grep')?.count || 0;
console.log(`    ${C.dim}${totalCmds.toLocaleString()} Bash calls across ${sessionsWithBash.toLocaleString()} sessions.${C.reset}`);
console.log(`    ${C.cyan}${shellPct.toFixed(1)}% are shell utilities — Claude Code loves the terminal.${C.reset}`);
if (lsCount > 0) {
  console.log(`    ${C.dim}ls called ${lsCount.toLocaleString()} times. The most used single command.${C.reset}`);
}
if (grepCount > 0) {
  console.log(`    ${C.dim}grep called ${grepCount.toLocaleString()} times — even though a dedicated Grep tool exists.${C.reset}`);
}

console.log();
console.log(`  ${C.dim}─── Share ───${C.reset}`);
console.log(`  ${C.dim}${totalCmds.toLocaleString()} Bash commands run. ls is #1 at ${lsCount.toLocaleString()} calls. #ClaudeCode${C.reset}`);
console.log();
