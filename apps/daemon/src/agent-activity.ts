import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';

const sensitive = /pass(wd|word)?|pwd|token|secret|key|auth|cred|cookie|\bbearer\b|connection[-_ ]?string|database[-_ ]?url|(?:^|\s)-p\S|(?:^|\s)-a\s|\bAKIA[0-9A-Z]{16}\b|-----BEGIN |\w+:\/\/|\b(?:sk|ghp|github_pat|xox[baprs]|ya29)[-_.][\w.-]+|\b[A-Za-z0-9_+/=-]{24,}\b/iu;

export function safeActivityLine(raw: string, token?: string) {
  const line = stripVTControlCharacters(raw).replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim();
  if (!line || /^[{["']/.test(line) || sensitive.test(line) || (token && line.includes(token))) return undefined;
  return Array.from(line).slice(0, 180).join('');
}

// Wait for a line boundary before checking for secrets, even when they span chunks.
export function activityChunks(output: (line: string) => void) {
  const decoder = new StringDecoder('utf8');
  let partial = '';
  let oversized = false;
  return (chunk: Buffer) => {
    const parts = decoder.write(chunk).split('\n');
    for (const [index, part] of parts.entries()) {
      if (!oversized && partial.length + part.length <= 4096) partial += part;
      else oversized = true;
      if (index === parts.length - 1) break;
      if (!oversized) output(partial);
      partial = '';
      oversized = false;
    }
  };
}

export function toolSummary(tool: string, cmd?: string, args?: unknown) {
  if (!cmd) return tool;
  if (cmd === 'shell.exec' && args && typeof args === 'object' && 'command' in args && typeof args.command === 'string') {
    const executable = args.command.trimStart().match(/^[\w.-]+(?=\s|$)/)?.[0];
    if (executable && /^(?:ls|pwd|git|node|npm|pnpm|python3?|make|go|cargo|rg|find|cat|echo|curl|bash|sh|docker)$/.test(executable)) return `${cmd} · ${executable}`;
  }
  return cmd;
}

const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MAX_SNIPPET_RAW_LINE = 4096;

export function safeToolName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = stripVTControlCharacters(raw)
    .trim()
    .replace(/^(?:mcp__octopus__|mcp_octopus_)/, '');
  if (!cleaned || !TOOL_NAME_RE.test(cleaned)) return undefined;
  return cleaned;
}

function cleanActivityText(raw: string): string {
  return stripVTControlCharacters(raw).replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim();
}

function normalizeSnippetLine(raw: string): string {
  return cleanActivityText(raw)
    .replace(/^\s*(?:[#>*\-+]+|\d+\.)\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isUnsafeActivityText(raw: string, token?: string): boolean {
  const clean = cleanActivityText(raw);
  if (!clean) return false;
  if (/^[{["']/.test(clean) || sensitive.test(clean) || Boolean(token && clean.includes(token))) return true;
  const normalized = normalizeSnippetLine(raw);
  if (!normalized) return false;
  return /^[{["']/.test(normalized) || sensitive.test(normalized) || Boolean(token && normalized.includes(token));
}

export function createActivitySnippet(maxChars = 96, token?: string) {
  let currentRaw = '';
  let currentTainted = false;
  let lastSafeLine = '';

  const formatTruncated = (text: string): string | undefined => {
    if (!text || isUnsafeActivityText(text, token)) return undefined;
    const chars = Array.from(text);
    return chars.length > maxChars ? `…${chars.slice(-(maxChars - 1)).join('')}` : text;
  };

  return {
    reset() {
      currentRaw = '';
      currentTainted = false;
      lastSafeLine = '';
    },
    push(chunk: string): string | undefined {
      if (!chunk) return undefined;
      const parts = chunk.split(/\r?\n/);
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];
        if (!currentTainted) {
          if (currentRaw.length + part.length > MAX_SNIPPET_RAW_LINE) {
            currentTainted = true;
            currentRaw = '';
          } else {
            currentRaw += part;
            if (isUnsafeActivityText(currentRaw, token)) currentTainted = true;
          }
        }
        if (i < parts.length - 1) {
          if (currentTainted) {
            lastSafeLine = '';
          } else {
            const normalized = normalizeSnippetLine(currentRaw);
            if (normalized) lastSafeLine = normalized;
          }
          currentRaw = '';
          currentTainted = false;
        }
      }
      if (currentTainted) return undefined;
      const currentNormalized = normalizeSnippetLine(currentRaw);
      if (currentNormalized) {
        const combined = currentNormalized.length < 4 && lastSafeLine
          ? `${lastSafeLine} ${currentNormalized}`
          : currentNormalized;
        return formatTruncated(combined);
      }
      return lastSafeLine ? formatTruncated(lastSafeLine) : undefined;
    },
  };
}
