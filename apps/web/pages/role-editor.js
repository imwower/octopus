import { esc, opt, EFFORT, groupedModelOptions, modelDisabled, modelName, modelLabel } from '../ui.js';

export const ROLES = ['main', 'worker'];
export const BAD_MODEL = ['MODEL_REFERENCE_INVALID', 'MODEL_CAPABILITY_INCOMPATIBLE', 'MODEL_DISABLED'];

export function roleModelSelect(role, id, attrs, empty, providers, value, error) {
  return `<select id="${id}" class="sel" ${attrs} aria-label="${role} 的模型">${empty}${groupedModelOptions(providers, value, error)}</select>`;
}

export const inheritSourceLabel = (channel, parentField) => (channel && parentField?.source === 'project' ? '继承项目' : '继承系统默认');

export function inheritModelOption(channel, parentModel, providers, currentValue) {
  const eff = parentModel?.effective;
  const disabled = Boolean(eff && (parentModel.error === 'MODEL_DISABLED' || modelDisabled(providers, eff)));
  const detail = !eff ? '未设置' : disabled ? `${modelName(eff)} · 已禁用` : modelLabel(eff, providers);
  return opt('', esc(`${inheritSourceLabel(channel, parentModel)}（${detail}）`), currentValue ?? '');
}

export function roleEffortOverrideSelect(id, role, currentValue, attrs, channel, parentEffort) {
  const effortLabel = EFFORT[parentEffort?.effective ?? ''] ?? (parentEffort?.effective ? esc(parentEffort.effective) : EFFORT['']);
  const inheritLabel = `${inheritSourceLabel(channel, parentEffort)}（${effortLabel}）`;
  const opts = ['low', 'medium', 'high', 'max'].map(k => opt(k, EFFORT[k], currentValue ?? '')).join('');
  return `<select class="sel" id="${id}" ${attrs} aria-label="${role} 的思考强度">${opt('', inheritLabel, currentValue ?? '')}${opts}</select>`;
}

export function modelWarnTag(error, disabled = false) {
  if (error === 'MODEL_DISABLED' || disabled) return '<span class="tag warn">已禁用</span>';
  if (error && BAD_MODEL.includes(error)) return '<span class="tag warn">不可用</span>';
  return '';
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
