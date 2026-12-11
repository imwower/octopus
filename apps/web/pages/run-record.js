import { peerCommand, peerResult } from '../model.js';
import { esc } from '../ui.js';

const RULE_SCOPE = { project: '规则·本项目', global: '规则·全局' };

export function recordWithPeerResult(row, needCall) {
  return peerCommand(row) && row.outcome === 'succeeded' && !peerResult(row) ? needCall(row.id) ?? row : row;
}

export function recordCallLabel(row) {
  return `<code translate="no">${esc(row.cmd)}</code>${row.target ? ` @ <span translate="no">${esc(row.target)}</span>` : ''}`;
}

export function recordRuleTag(row) {
  return RULE_SCOPE[row.rule_scope] ? `<span class="tag">${RULE_SCOPE[row.rule_scope]}</span>` : '';
}

export function runRecordRow({ tag, rowClass, rowAttrs = '', lineClass = '', line, status, time, metaClass, body }) {
  const meta = `${status}<span class="rec-t">${time}</span>`;
  return `<${tag} class="rec${rowClass}"${rowAttrs}><div class="rec-line${lineClass}">${line}${metaClass ? `<span class="${metaClass}">${meta}</span>` : meta}</div>${body}</${tag}>`;
}
