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
