import { esc, groupedModelOptions } from '../ui.js';

export const ROLES = ['chat', 'main', 'worker'];
export const BAD_MODEL = ['MODEL_REFERENCE_INVALID', 'MODEL_CAPABILITY_INCOMPATIBLE', 'MODEL_DISABLED'];

export function roleModelSelect(role, id, attrs, empty, providers, value, error) {
  return `<select id="${id}" class="sel" ${attrs} aria-label="${role} 的模型">${empty}${groupedModelOptions(providers, value, error)}</select>`;
}

export function roleDutyDraft(role, id, attrs, value, extraClass = '') {
  return `<textarea id="${id}" class="txt area${extraClass}" ${attrs} aria-label="${role} 的职责提示词">${esc(value)}</textarea>`;
}

export function roleDraftActions(save, cancel, busy) {
  return `<div class="row"><button class="btn primary sm" data-act="${save}" ${busy ? 'disabled' : ''}>保存</button><button class="btn sm" data-act="${cancel}">取消</button></div>`;
}

export function rolePromptChange(draft, restore) {
  const prompt = draft.trim();
  return restore ? { prompt: null } : prompt ? { prompt } : null;
}
