#!/usr/bin/env node
/**
 * Agent Usage & Quota Inspector for Discogenius (Grok Bot / PO helper).
 *
 * Inspects real-time usage limits and cooldown states across:
 *   1. Claude Code (reads ~/.claude & %APPDATA%/Claude/plan-usage-history.json + GitHub cooldowns)
 *   2. Gemini CLI / Antigravity (checks local/GitHub quota state & rate-limit cooldowns)
 * Cursor cloud agents are not used for Discogenius.
 *
 * Usage:
 *   node scripts/agent-env/usage-status.mjs            # Human/bot-readable summary table
 *   node scripts/agent-env/usage-status.mjs --json     # Structured JSON for Grok Bot automation
 *   node scripts/agent-env/usage-status.mjs --record-exhausted <claude|gemini> [--minutes 60]
 *   node scripts/agent-env/usage-status.mjs --clear <claude|gemini>
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const STATE_FILE = path.join(REPO_ROOT, 'config', '.agent-usage-state.json');
const REPO = process.env.DISCOGENIUS_REPO || 'rhjanssen/discogenius';

function loadLocalCooldownState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    }
  } catch {
    // ignore corrupt state file
  }
  return { cooldowns: {} };
}

function saveLocalCooldownState(state) {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.warn(`warn: could not write ${STATE_FILE}: ${err.message}`);
  }
}

export function recordAgentCooldown(agent, minutes = 60, reason = 'Usage limit reached') {
  const state = loadLocalCooldownState();
  const expiresAt = new Date(Date.now() + minutes * 60 * 1000).toISOString();
  state.cooldowns[agent] = {
    exhaustedAt: new Date().toISOString(),
    expiresAt,
    reason,
  };
  saveLocalCooldownState(state);
  return state.cooldowns[agent];
}

export function clearAgentCooldown(agent) {
  const state = loadLocalCooldownState();
  delete state.cooldowns[agent];
  saveLocalCooldownState(state);
}

function isCooldownActive(cooldown) {
  if (!cooldown || !cooldown.expiresAt) return false;
  return new Date(cooldown.expiresAt).getTime() > Date.now();
}

/**
 * Reads Claude Desktop / Claude Code's local plan-usage-history.json if present on this machine.
 * Fields in Claude's telemetry:
 *   fh = 5-hour rolling window usage % (0-100)
 *   sd = 7-day rolling window usage % (0-100)
 *   xu = extra usage %
 */
function readClaudePlanUsage() {
  const candidates = [
    process.env.APPDATA ? path.join(process.env.APPDATA, 'Claude', 'plan-usage-history.json') : null,
    path.join(os.homedir(), 'AppData', 'Roaming', 'Claude', 'plan-usage-history.json'),
    path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'plan-usage-history.json'),
    path.join(os.homedir(), '.config', 'Claude', 'plan-usage-history.json'),
  ].filter(Boolean);

  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const samples = Array.isArray(data?.samples) ? data.samples : [];
      for (let i = samples.length - 1; i >= 0; i--) {
        const s = samples[i];
        if (s && s.u && (typeof s.u.fh === 'number' || typeof s.u.sd === 'number')) {
          return {
            source: file,
            sampledAt: s.t ? new Date(s.t).toISOString() : null,
            fiveHourPercent: s.u.fh ?? 0,
            sevenDayPercent: s.u.sd ?? 0,
            extraUsagePercent: s.u.xu ?? 0,
          };
        }
      }
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Finds the installed Claude Code CLI executable on Windows/macOS/Linux.
 */
export function findClaudeExecutable() {
  try {
    execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['claude'], { stdio: 'ignore' });
    return 'claude';
  } catch {
    // Search %APPDATA%/Claude/claude-code/<version>/<hash>/claude.exe on Windows
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const claudeCodeDir = path.join(appData, 'Claude', 'claude-code');
    try {
      if (fs.existsSync(claudeCodeDir)) {
        const versions = fs.readdirSync(claudeCodeDir).sort().reverse();
        for (const ver of versions) {
          const verPath = path.join(claudeCodeDir, ver);
          if (!fs.statSync(verPath).isDirectory()) continue;
          for (const sub of fs.readdirSync(verPath)) {
            const exe = path.join(verPath, sub, process.platform === 'win32' ? 'claude.exe' : 'claude');
            if (fs.existsSync(exe)) return exe;
          }
        }
      }
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Checks GitHub Issues for any active `quota-exhausted:<agent>` labels set by CI workflows
 * within the last 2 hours.
 */
function checkGitHubExhaustedLabels() {
  const exhausted = { claude: false, gemini: false };
  try {
    const out = execFileSync(
      'gh',
      ['issue', 'list', '--repo', REPO, '--state', 'open', '--json', 'number,labels,updatedAt', '--limit', '30'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const issues = JSON.parse(out);
    const cutoff = Date.now() - 2 * 60 * 60 * 1000; // 2 hours
    for (const issue of issues) {
      if (new Date(issue.updatedAt).getTime() < cutoff) continue;
      for (const lbl of issue.labels || []) {
        if (lbl.name === 'quota-exhausted:claude') exhausted.claude = true;
        if (lbl.name === 'quota-exhausted:gemini') exhausted.gemini = true;
      }
    }
  } catch {
    // ignore if offline or gh unavailable
  }
  return exhausted;
}

// A 5-hour usage sample older than five hours describes a window that has already rolled over.
const QUOTA_VAR_MAX_AGE_MS = 5 * 60 * 60 * 1000;

function freshQuotaVar(payload, now = Date.now()) {
  const updatedAt = Date.parse(payload?.updatedAt ?? '');
  return Number.isFinite(updatedAt) && now - updatedAt < QUOTA_VAR_MAX_AGE_MS ? payload : null;
}

function readGitHubQuotaVar() {
  try {
    const raw = execFileSync('gh', ['variable', 'get', 'AGENT_QUOTA_STATUS', '--repo', REPO], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return freshQuotaVar(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeGitHubQuotaVar(payload) {
  try {
    execFileSync(
      'gh',
      ['variable', 'set', 'AGENT_QUOTA_STATUS', '--repo', REPO, '--body', JSON.stringify(payload)],
      { stdio: 'ignore' },
    );
  } catch {
    // ignore if gh lacks permission in a restricted environment
  }
}

export function getAgentUsageStatus({ syncToGitHub = true } = {}) {
  const state = loadLocalCooldownState();
  const ghExhausted = checkGitHubExhaustedLabels();
  const ghQuotaVar = readGitHubQuotaVar();
  const claudeTelemetry = readClaudePlanUsage();
  const claudeExe = findClaudeExecutable();

  // 1. Evaluate Claude status (fall back to GitHub-synced telemetry when running inside Grok Bot's Cloud VM)
  const claudeCooldown = isCooldownActive(state.cooldowns?.claude) ? state.cooldowns.claude : null;
  const claude5h = claudeTelemetry?.fiveHourPercent ?? ghQuotaVar?.claude?.fiveHourUsagePercent ?? null;
  const claude7d = claudeTelemetry?.sevenDayPercent ?? ghQuotaVar?.claude?.sevenDayUsagePercent ?? null;
  const claudeSampledAt = claudeTelemetry?.sampledAt ?? ghQuotaVar?.claude?.sampledAt ?? null;
  const claudeOutByTelemetry = (claude5h !== null && claude5h >= 98) || (claude7d !== null && claude7d >= 99);
  const claudeAvailable = !claudeCooldown && !ghExhausted.claude && !claudeOutByTelemetry;

  // 2. Evaluate Gemini / Antigravity status
  const geminiCooldown = isCooldownActive(state.cooldowns?.gemini) ? state.cooldowns.gemini : null;
  const geminiAvailable = !geminiCooldown && !ghExhausted.gemini;

  // Between Claude and Gemini, if Claude's 5-hour usage is >= 75%, prefer Gemini to balance load.
  let recommended = null;
  let recommendationReason = '';

  if (claudeAvailable && geminiAvailable) {
    if (claude5h !== null && claude5h >= 75) {
      recommended = 'gemini';
      recommendationReason = `Both available; Claude 5h window is at ${claude5h}%, routing to Gemini to preserve Claude headroom.`;
    } else {
      recommended = 'claude';
      recommendationReason = `Claude has plenty of quota (5h: ${claude5h ?? 'OK'}%, 7d: ${claude7d ?? 'OK'}%) and Gemini is ready as failover.`;
    }
  } else if (claudeAvailable) {
    recommended = 'claude';
    recommendationReason = 'Gemini is in cooldown; Claude has available quota.';
  } else if (geminiAvailable) {
    recommended = 'gemini';
    recommendationReason = 'Claude reached its usage limit; failing over to Gemini.';
  } else {
    recommended = 'none';
    recommendationReason = 'Claude and Gemini are both out of quota.';
  }

  const result = {
    checkedAt: new Date().toISOString(),
    recommendedAgent: recommended,
    recommendationReason,
    priorityOrder: ['claude', 'gemini'],
    agents: {
      claude: {
        available: claudeAvailable,
        priority: 1,
        sharesQuotaWithGrokBot: false,
        fiveHourUsagePercent: claude5h,
        sevenDayUsagePercent: claude7d,
        telemetrySampledAt: claudeSampledAt,
        localCliInstalled: Boolean(claudeExe),
        localCliPath: claudeExe,
        cooldown: claudeCooldown,
        githubExhaustedFlag: ghExhausted.claude,
        triggers: {
          label: 'agent:claude',
          mention: '@claude',
          cliCloud: 'node scripts/agent-env/dispatch.mjs --to claude-cloud --issue <N>',
          cliGitHub: 'node scripts/agent-env/dispatch.mjs --to claude-gh --issue <N>',
        },
      },
      gemini: {
        available: geminiAvailable,
        priority: 1,
        sharesQuotaWithGrokBot: false,
        cooldown: geminiCooldown,
        githubExhaustedFlag: ghExhausted.gemini,
        triggers: {
          label: 'agent:gemini',
          mention: '@gemini',
          cliGitHub: 'node scripts/agent-env/dispatch.mjs --to gemini --issue <N>',
          cliLocalAntigravity: 'node scripts/agent-env/dispatch.mjs --to antigravity --issue <N>',
        },
      },
    },
  };

  if (syncToGitHub && claudeTelemetry) {
    writeGitHubQuotaVar({
      updatedAt: result.checkedAt,
      recommendedAgent: recommended,
      claude: {
        available: claudeAvailable,
        fiveHourUsagePercent: claude5h,
        sevenDayUsagePercent: claude7d,
        sampledAt: claudeSampledAt,
      },
      gemini: { available: geminiAvailable },
    });
  }

  return result;
}

// CLI entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  if (args[0] === '--record-exhausted' && args[1]) {
    const agent = args[1].toLowerCase();
    const minIdx = args.indexOf('--minutes');
    const minutes = minIdx !== -1 ? Number(args[minIdx + 1]) || 60 : 60;
    const entry = recordAgentCooldown(agent, minutes, 'Recorded via usage-status CLI');
    console.log(`Recorded quota cooldown for '${agent}' until ${entry.expiresAt}`);
    process.exit(0);
  }
  if (args[0] === '--clear' && args[1]) {
    const agent = args[1].toLowerCase();
    clearAgentCooldown(agent);
    console.log(`Cleared quota cooldown for '${agent}'`);
    process.exit(0);
  }

  const status = getAgentUsageStatus();
  if (args.includes('--json')) {
    console.log(JSON.stringify(status, null, 2));
  } else {
    console.log('=== Discogenius Multi-Agent Usage & Quota Status ===');
    console.log(`Checked at:        ${status.checkedAt}`);
    console.log(`Recommended Agent: ${status.recommendedAgent.toUpperCase()}`);
    console.log(`Reason:            ${status.recommendationReason}\n`);

    const c = status.agents.claude;
    console.log(
      `[1] CLAUDE       | Available: ${c.available ? 'YES' : 'NO '} | 5h Usage: ${c.fiveHourUsagePercent !== null ? `${c.fiveHourUsagePercent}%` : 'n/a'} | 7d Usage: ${c.sevenDayUsagePercent !== null ? `${c.sevenDayUsagePercent}%` : 'n/a'} | Trigger: label 'agent:claude' or '@claude'`,
    );
    const g = status.agents.gemini;
    console.log(
      `[2] GEMINI       | Available: ${g.available ? 'YES' : 'NO '} | Quota: ${g.available ? 'OK' : 'COOLDOWN'}                            | Trigger: label 'agent:gemini' or '@gemini'`,
    );
  }
}
