// 聊天内声明式交互块（Gen UI Phase 1）纯渲染与表单采集模块。
// 严禁内联 style= 与裸色值。
window.OCTO_GENUI = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const markdown = value => {
    if (typeof window.OCTO_MARKDOWN !== 'function') throw new Error('OCTO_MARKDOWN is not loaded');
    return window.OCTO_MARKDOWN(String(value ?? ''));
  };
  const TEXT_TONES = new Set(['default', 'muted', 'accent', 'danger']);
  const METRIC_TONES = new Set(['default', 'good', 'warn', 'danger']);
  const CHART_TONES = new Set(['accent', 'good', 'warn', 'danger', 'muted']);
  const CHART_PALETTE = ['accent', 'good', 'warn', 'danger', 'muted'];
  const ACTION_STYLES = { primary: ' primary', default: '', danger: ' danger' };
  const DONUT_R = 44;
  const DONUT_C = 2 * Math.PI * DONUT_R;
  const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  function fmtValue(value, unit) {
    const num = Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
    return unit ? `${num}${unit}` : num;
  }

  function renderChart(block) {
    const items = Array.isArray(block.items) ? block.items : [];
    const title = block.title ? `<div class="genui-chart-title" translate="no">${esc(block.title)}</div>` : '';
    if (block.kind === 'donut') {
      const total = items.reduce((sum, item) => sum + (Number(item.value) > 0 ? Number(item.value) : 0), 0);
      let offset = 0;
      const segs = items.map((item, idx) => {
        const val = Number(item.value) > 0 ? Number(item.value) : 0;
        if (!val || !total) return '';
        const tone = CHART_TONES.has(item.tone) ? item.tone : CHART_PALETTE[idx % CHART_PALETTE.length];
        const len = (val / total) * DONUT_C;
        const dash = `${len.toFixed(2)} ${Math.max(0, DONUT_C - len).toFixed(2)}`;
        const seg = `<circle class="genui-donut-seg genui-tone-${tone}" cx="60" cy="60" r="${DONUT_R}" stroke-dasharray="${dash}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 60 60)"></circle>`;
        offset += len;
        return seg;
      }).join('');
      const legend = items.map((item, idx) => {
        const val = Number(item.value) > 0 ? Number(item.value) : 0;
        const tone = CHART_TONES.has(item.tone) ? item.tone : CHART_PALETTE[idx % CHART_PALETTE.length];
        const pct = total > 0 ? `${Math.round((val / total) * 100)}%` : '0%';
        return `<li class="genui-legend-item"><span class="genui-legend-dot genui-tone-${tone}" aria-hidden="true"></span><span class="genui-legend-label" translate="no">${esc(item.label)}</span><span class="genui-legend-val" translate="no">${esc(fmtValue(val, item.unit))} · ${pct}</span></li>`;
      }).join('');
      return `<div class="genui-chart genui-chart-donut">${title}<div class="genui-donut-wrap">
        <svg class="genui-donut-svg" viewBox="0 0 120 120" role="img" aria-label="${esc(block.title || 'Donut chart')}">
          <circle class="genui-donut-track" cx="60" cy="60" r="${DONUT_R}"></circle>
          ${segs}
        </svg>
        <ul class="genui-legend">${legend}</ul>
      </div></div>`;
    }
    const max = items.reduce((m, item) => Math.max(m, Number(item.value) > 0 ? Number(item.value) : 0), 0);
    const rows = items.map((item, idx) => {
      const val = Number(item.value) > 0 ? Number(item.value) : 0;
      const tone = CHART_TONES.has(item.tone) ? item.tone : CHART_PALETTE[idx % CHART_PALETTE.length];
      const w = max > 0 ? Math.max(val > 0 ? 4 : 0, Math.round((val / max) * 200)) : 0;
      return `<div class="genui-bar-row">
        <div class="genui-bar-meta"><span class="genui-bar-label" translate="no">${esc(item.label)}</span><span class="genui-bar-val" translate="no">${esc(fmtValue(val, item.unit))}</span></div>
        <svg class="genui-bar-svg" viewBox="0 0 200 10" preserveAspectRatio="none" aria-hidden="true">
          <rect class="genui-bar-track" x="0" y="0" width="200" height="10" rx="5"></rect>
          <rect class="genui-bar-fill genui-tone-${tone}" x="0" y="0" width="${w}" height="10" rx="5"></rect>
        </svg>
      </div>`;
    }).join('');
    return `<div class="genui-chart genui-chart-bar">${title}<div class="genui-bars">${rows}</div></div>`;
  }

  function renderForm(block, ctx) {
    const disabled = ctx.locked || ctx.busy ? ' disabled' : '';
    const values = ctx.answer?.kind === 'form' && ctx.answer.values ? ctx.answer.values : (ctx.draft ?? {});
    const fields = (block.fields ?? []).map((f, idx) => {
      const id = `genui-f-${ctx.msgId}-${idx}`;
      const val = Object.prototype.hasOwnProperty.call(values, f.name) ? values[f.name] : f.default;
      const reqMark = f.required ? '<span class="req" aria-hidden="true">*</span>' : '';
      if (f.type === 'checkbox') {
        const checked = val ? ' checked' : '';
        return `<label class="genui-check" for="${esc(id)}"><input id="${esc(id)}" type="checkbox" data-genui-field="${esc(f.name)}" data-genui-type="checkbox"${checked}${disabled}><span translate="no">${esc(f.label)}${reqMark}</span></label>`;
      }
      if (f.type === 'textarea') {
        return `<div class="field"><label for="${esc(id)}"><span translate="no">${esc(f.label)}</span>${reqMark}</label><textarea id="${esc(id)}" class="txt area genui-textarea" rows="2" data-genui-field="${esc(f.name)}" data-genui-type="textarea"${f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : ''}${f.required ? ' required' : ''}${disabled}>${esc(val ?? '')}</textarea></div>`;
      }
      if (f.type === 'select') {
        const selectedVal = typeof val === 'string' ? val : '';
        const opts = [
          `<option value="">—</option>`,
          ...(f.options ?? []).map(o => `<option value="${esc(o.value)}"${o.value === selectedVal ? ' selected' : ''}>${esc(o.label)}</option>`),
        ].join('');
        return `<div class="field"><label for="${esc(id)}"><span translate="no">${esc(f.label)}</span>${reqMark}</label><select id="${esc(id)}" class="sel" data-genui-field="${esc(f.name)}" data-genui-type="select"${f.required ? ' required' : ''}${disabled}>${opts}</select></div>`;
      }
      if (f.type === 'radio') {
        const selectedVal = typeof val === 'string' ? val : '';
        const groupName = `genui-r-${ctx.msgId}-${f.name}`;
        const radios = (f.options ?? []).map((o, oi) => {
          const rid = `${id}-${oi}`;
          return `<label class="genui-radio" for="${esc(rid)}"><input id="${esc(rid)}" type="radio" name="${esc(groupName)}" value="${esc(o.value)}" data-genui-field="${esc(f.name)}" data-genui-type="radio"${o.value === selectedVal ? ' checked' : ''}${disabled}><span translate="no">${esc(o.label)}</span></label>`;
        }).join('');
        return `<fieldset class="field genui-radios"><legend><span translate="no">${esc(f.label)}</span>${reqMark}</legend><div class="genui-radio-list">${radios}</div></fieldset>`;
      }
      return `<div class="field"><label for="${esc(id)}"><span translate="no">${esc(f.label)}</span>${reqMark}</label><input id="${esc(id)}" class="txt" type="text" data-genui-field="${esc(f.name)}" data-genui-type="text" value="${esc(val ?? '')}"${f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : ''}${f.required ? ' required' : ''}${disabled}></div>`;
    }).join('');
    const submitLabel = block.submit_label || '提交';
    const submitSpan = block.submit_label ? `<span translate="no">${esc(submitLabel)}</span>` : '提交';
    return `<form class="genui-form" data-genui-form="${esc(ctx.msgId)}" novalidate>${fields}<div class="genui-form-foot"><button type="button" class="btn primary sm" data-act="genui-submit" data-ai-human-only="true" data-msg="${esc(ctx.msgId)}"${disabled}>${ctx.busy ? '提交中…' : submitSpan}</button></div></form>`;
  }

  function renderBlock(block, ctx) {
    if (!block || typeof block !== 'object') return '';
    const trAttr = ctx.systemI18n ? '' : ' translate="no"';
    switch (block.type) {
      case 'card': {
        const head = (block.title || block.badge)
          ? `<div class="genui-card-head">${block.title ? `<span class="genui-card-title"${trAttr}>${esc(block.title)}</span>` : ''}${block.badge ? `<span class="tag"${trAttr}>${esc(block.badge)}</span>` : ''}</div>`
          : '';
        const body = (block.blocks ?? []).map(child => renderBlock(child, ctx)).join('');
        return `<section class="genui-card">${head}<div class="genui-card-body">${body}</div></section>`;
      }
      case 'stack': {
        const dir = block.direction === 'horizontal' ? ' is-row' : '';
        const body = (block.blocks ?? []).map(child => renderBlock(child, ctx)).join('');
        return `<div class="genui-stack${dir}">${body}</div>`;
      }
      case 'text': {
        const tone = TEXT_TONES.has(block.tone) ? block.tone : 'default';
        return `<div class="genui-text genui-tone-${tone}"${trAttr}>${markdown(block.content)}</div>`;
      }
      case 'kv': {
        const rows = (block.items ?? []).map(item => `<div class="genui-kv-row"><dt translate="no">${esc(item.label)}</dt><dd${trAttr}>${esc(item.value)}</dd></div>`).join('');
        return `<dl class="genui-kv">${rows}</dl>`;
      }
      case 'metrics': {
        const items = (block.items ?? []).map(item => {
          const tone = METRIC_TONES.has(item.tone) ? item.tone : 'default';
          const delta = item.delta ? `<span class="genui-metric-delta genui-tone-${tone}" translate="no">${esc(item.delta)}</span>` : '';
          return `<div class="genui-metric"><span class="genui-metric-label" translate="no">${esc(item.label)}</span><span class="genui-metric-val genui-tone-${tone}" translate="no">${esc(item.value)}</span>${delta}</div>`;
        }).join('');
        return `<div class="genui-metrics">${items}</div>`;
      }
      case 'chart':
        return renderChart(block);
      case 'actions': {
        const disabled = ctx.locked || ctx.busy ? ' disabled' : '';
        const buttons = (block.items ?? []).map(item => {
          const styleCls = ACTION_STYLES[item.tone ?? item.style] ?? '';
          const picked = ctx.answer?.kind === 'action' && ctx.answer.action_id === item.id ? ' is-picked' : '';
          return `<button type="button" class="btn sm${styleCls}${picked}" data-ai-human-only="true" data-act="genui-action" data-msg="${esc(ctx.msgId)}" data-action="${esc(item.id)}"${disabled}><span${trAttr}>${esc(item.label)}</span></button>`;
        }).join('');
        return `<div class="genui-actions">${buttons}</div>`;
      }
      case 'form':
        return renderForm(block, ctx);
      default:
        return '';
    }
  }

  function renderUiBlock(spec, opts = {}) {
    if (!spec || !Array.isArray(spec.blocks) || !spec.blocks.length) return '';
    const msgId = String(opts.messageId ?? '');
    const answer = opts.answer ?? null;
    const busy = Boolean(opts.busy);
    const locked = Boolean(answer);
    const systemI18n = spec._system_i18n === true;
    const ctx = { msgId, answer, busy, locked, draft: opts.draft ?? null, systemI18n };
    const title = spec.title ? `<div class="genui-title"${systemI18n ? '' : ' translate="no"'}>${esc(spec.title)}</div>` : '';
    const body = spec.blocks.map(block => renderBlock(block, ctx)).join('');
    const err = opts.error ? `<div class="field-err genui-err" role="alert">${esc(opts.error)}</div>` : '';
    const executed = answer?.execution?.mode === 'executed';
    const status = answer
      ? `<div class="genui-status"><span class="pill s-ok">${executed ? '已执行' : '已提交'}</span><span class="genui-status-text"${executed ? '' : ' translate="no"'}>${esc(answer.summary || answer.label || '')}</span></div>`
      : busy
        ? '<div class="genui-status"><span class="pill s-running">提交中…</span></div>'
        : '';
    const cls = `genui${locked ? ' is-locked' : ''}${busy ? ' is-busy' : ''}`;
    return `<div class="${cls}" data-genui-msg="${esc(msgId)}">${title}${body}${err}${status}</div>`;
  }

  function findFormSpec(spec) {
    if (!spec || !Array.isArray(spec.blocks)) return null;
    const walk = blocks => {
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'form') return b;
        if ((b.type === 'card' || b.type === 'stack') && Array.isArray(b.blocks)) {
          const found = walk(b.blocks);
          if (found) return found;
        }
      }
      return null;
    };
    return walk(spec.blocks);
  }

  function collectUiForm(formEl, spec) {
    const formSpec = findFormSpec(spec);
    if (!formSpec || !formEl?.querySelectorAll) return null;
    const nodes = [...formEl.querySelectorAll('[data-genui-field]')];
    if (!nodes.length) return null;
    const values = Object.create(null);
    for (const field of formSpec.fields) {
      if (RESERVED_KEYS.has(field.name)) continue;
      const matched = nodes.filter(el => el.dataset?.genuiField === field.name);
      if (field.type === 'checkbox') {
        values[field.name] = Boolean(matched[0]?.checked);
      } else if (field.type === 'radio') {
        const picked = matched.find(el => el.checked);
        values[field.name] = picked ? String(picked.value ?? '') : '';
      } else {
        values[field.name] = matched[0] ? String(matched[0].value ?? '') : '';
      }
    }
    return values;
  }

  function validateUiForm(spec, values) {
    const formSpec = findFormSpec(spec);
    if (!formSpec) return '无法提交表单';
    for (const field of formSpec.fields) {
      if (!field.required) continue;
      const val = values && Object.prototype.hasOwnProperty.call(values, field.name) ? values[field.name] : undefined;
      if (field.type === 'checkbox') {
        if (!val) return '请填写必填项';
      } else if (field.type === 'select' || field.type === 'radio') {
        if (typeof val !== 'string' || val === '') return '请填写必填项';
      } else if (!String(val ?? '').trim()) {
        return '请填写必填项';
      }
    }
    return null;
  }

  // 正文与卡片文案重复判定：按完整展示行或完整键值严格匹配，仅剥离行首列表符号，保留正负号与字段边界。
  const leadingBulletRe = /^\s*(?:[•·‣▪▫◦–—]|[-*+](?=\s)|\d+[.)、](?=\s))\s*/;
  const normalizeLine = line => String(line ?? '')
    .replace(leadingBulletRe, '')
    .replace(/\s*[:：]\s*/g, ':')
    .replace(/\s+/g, ' ')
    .trim();
  const splitNormalizedLines = value => String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(normalizeLine)
    .filter(Boolean);

  function addNormalizedLines(value, set) {
    for (const line of splitNormalizedLines(value)) set.add(line);
  }

  function collectBlockLines(block, set) {
    if (!block || typeof block !== 'object') return;
    if (Array.isArray(block)) {
      for (const child of block) collectBlockLines(child, set);
      return;
    }
    if (block.title) addNormalizedLines(block.title, set);
    if (block.badge) addNormalizedLines(block.badge, set);
    if (block.content) addNormalizedLines(block.content, set);
    if (block.submit_label) addNormalizedLines(block.submit_label, set);
    if (Array.isArray(block.items)) {
      for (const item of block.items) {
        if (!item || typeof item !== 'object') continue;
        const hasLabel = Boolean(item.label);
        const hasValue = item.value !== undefined && item.value !== null && String(item.value).trim() !== '';
        if (hasLabel && hasValue) {
          const val = String(item.value).trim();
          const unit = item.unit ? String(item.unit).trim() : '';
          const delta = item.delta ? String(item.delta).trim() : '';
          const variants = [val];
          if (unit) variants.push(`${val}${unit}`, `${val} ${unit}`);
          if (delta) {
            variants.push(`${val} ${delta}`);
            if (unit) variants.push(`${val}${unit} ${delta}`, `${val} ${unit} ${delta}`);
          }
          for (const v of variants) addNormalizedLines(`${item.label}:${v}`, set);
        } else if (hasLabel) {
          addNormalizedLines(item.label, set);
        } else if (hasValue) {
          addNormalizedLines(String(item.value), set);
        }
      }
    }
    if (Array.isArray(block.fields)) {
      for (const field of block.fields) {
        if (!field || typeof field !== 'object') continue;
        if (field.label) addNormalizedLines(field.label, set);
      }
    }
    if (Array.isArray(block.blocks)) collectBlockLines(block.blocks, set);
  }

  function isRedundantBody(body, spec) {
    if (!spec || typeof spec !== 'object') return false;
    const bodyLines = splitNormalizedLines(body);
    if (!bodyLines.length) return false;
    const cardLines = new Set();
    if (spec.title) addNormalizedLines(spec.title, cardLines);
    collectBlockLines(spec.blocks, cardLines);
    if (!cardLines.size) return false;
    return bodyLines.every(line => cardLines.has(line));
  }

  return { renderUiBlock, collectUiForm, validateUiForm, isRedundantBody };
})();
