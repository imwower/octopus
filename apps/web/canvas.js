// Gen UI 场景 2：对话生成的动态交互 UI 与沙盒画布运行时。
// 严禁内联 style 属性与裸色值。
window.OCTO_CANVAS = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const INLINE_MIN_H = 180;
  const INLINE_MAX_H = 380;
  const SEND_MAX_LEN = 2000;
  const ACTION_NAME_MAX = 120;
  const SEND_THROTTLE_MS = 800;
  const CANVAS_MAX_CONCURRENCY = 6;
  const CANVAS_GLOBAL_MAX_INFLIGHT = 4;
  const CANVAS_BATCH_MAX = 5;

  const ICONS = {
    open: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/></svg>',
    download: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19h14"/></svg>',
    code: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.5 8L4 12l4.5 4M15.5 8L20 12l-4.5 4M13.5 5.5l-3 13"/></svg>',
    preview: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="3"/></svg>',
    back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>',
    layers: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4L3.5 9 12 14l8.5-5zM3.5 14l8.5 5 8.5-5"/></svg>',
    restore: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12a8 8 0 1 0 2.3-5.7M4 5v5h5"/></svg>',
    shield: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z"/></svg>',
    pin: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 4l5 5-3 1-4 4 1 3-1 1-4-4-5 5M14 5l-4 4-3-1-1 1 4 4"/></svg>',
    fix: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 0 5.4-5.4l-2.3 2.3-2.1-.7-.7-2.1 2.1-2.5z"/></svg>',
  };

  function sanitizeCanvasError(raw) {
    const text = String(raw ?? '')
      .split(/\r?\n[^\S\r\n]*at\s+/)[0]
      .replace(/\s+at\s+[\s\S]*$/, '')
      .replace(/\b(?:https?|wss?):\/\/[^\s<>"')]+/gi, '[REDACTED]')
      .replace(/\b(Bearer\s+[A-Za-z0-9._~+/=-]+|Basic\s+[A-Za-z0-9+/=._-]+)/gi, auth => `${auth.split(/\s/, 1)[0]} [REDACTED]`)
      .replace(/\b(?:ocn|oct|sk|pk|tok|ghp|glpat)[_-][A-Za-z0-9._-]{6,}/gi, '[REDACTED]')
      .replace(/(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]*?(?:password|passwd|secret|token|api[_-]?key|authorization|cookie))\s*[:=]\s*[^\s,;'"&]+/gi, '$1=[REDACTED]')
      .replace(/\s+/g, ' ')
      .trim();
    return text.length > 240 ? `${text.slice(0, 240)}…` : text;
  }

  function formatFixMessage({ id = '', title = '', version = 1, error = '' } = {}) {
    const cleanTitle = String(title || '画布').trim().slice(0, 120);
    const cleanId = String(id || '').trim().slice(0, 80);
    const ver = Number(version) || 1;
    const cleanErr = sanitizeCanvasError(error);
    if (cleanErr) {
      return `[画布修复请求] 画布「${cleanTitle}」（id: ${cleanId}，v${ver}）运行异常：${cleanErr}。请检查并更新画布修复该问题。`.slice(0, SEND_MAX_LEN);
    }
    return `[画布修复请求] 请检查并修复画布「${cleanTitle}」（id: ${cleanId}，v${ver}）。`.slice(0, SEND_MAX_LEN);
  }

  function clampNum(v, lo, hi) {
    if (!Number.isFinite(v)) return lo;
    return Math.min(Math.max(v, lo), hi);
  }

  function safeJsonForScript(value) {
    return JSON.stringify(value)
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026')
      .replaceAll(' ', '\\u2028')
      .replaceAll(' ', '\\u2029');
  }

  function buildBridgeScript(canvasId, version, mode) {
    const cid = safeJsonForScript(String(canvasId ?? ''));
    const ver = safeJsonForScript(Number(version) || 1);
    const m = safeJsonForScript(mode === 'full' ? 'full' : 'inline');
    return `<script>(function(){
  (function(){
    var proto=typeof HTMLCanvasElement==='function'&&HTMLCanvasElement.prototype;
    if(!proto||typeof proto.getContext!=='function')return;
    var orig=proto.getContext;
    proto.getContext=function(type,attrs){
      if(type==='webgl'||type==='webgl2'||type==='experimental-webgl'){
        if(!attrs||typeof attrs!=='object')attrs={preserveDrawingBuffer:true};
        else if(attrs.preserveDrawingBuffer===void 0)attrs=Object.assign({},attrs,{preserveDrawingBuffer:true});
      }
      return orig.call(this,type,attrs);
    };
  })();
  var canvasId=${cid};
  var version=${ver};
  var mode=${m};
  var current={theme:null,tokens:{},snapshot:null};
  var hasData=false;
  var listeners=[];
  var pending={};
  var inFlight=0;
  var reqSeq=0;
  var MAX_CONCURRENCY=${CANVAS_MAX_CONCURRENCY};
  var BATCH_MAX=${CANVAS_BATCH_MAX};
  function makeErr(code,message,details){
    var e=new Error(String(message||'画布调用失败'));
    e.code=String(code||'EXECUTION_FAILED');
    if(details!==void 0)e.details=details;
    return e;
  }
  function nextReqId(){
    reqSeq+=1;
    return 'cvr_'+reqSeq+'_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,8);
  }
  function applyTokens(tokens){
    if(!tokens||typeof tokens!=='object')return;
    var root=document.documentElement;
    if(!root||!root.style)return;
    var keys=Object.keys(tokens);
    for(var i=0;i<keys.length;i++){
      var k=keys[i],v=tokens[k];
      if(typeof v==='string'&&/^--[a-z][a-z0-9-]{0,47}$/i.test(k)){
        try{root.style.setProperty(k,v);}catch(_){}
      }
    }
  }
  function notify(){
    for(var i=0;i<listeners.length;i++){
      try{listeners[i](current);}catch(_){}
    }
  }
  function post(msg){
    try{if(window.parent&&window.parent!==window)window.parent.postMessage(msg,'*');}catch(_){}
  }
  function captureViewport(){
    return new Promise(function(resolve){
      var W=Math.max(1,Math.round(window.innerWidth||(document.documentElement&&document.documentElement.clientWidth)||0));
      var H=Math.max(1,Math.round(window.innerHeight||(document.documentElement&&document.documentElement.clientHeight)||0));
      var dpr=window.devicePixelRatio||1;
      var liveCanvases=Array.prototype.slice.call(document.querySelectorAll('canvas'));
      var canvasPngs=new Map();
      for(var ci=0;ci<liveCanvases.length;ci++){
        var c=liveCanvases[ci],cpng='';
        if(c.width&&c.height){try{cpng=c.toDataURL('image/png');}catch(_){}}
        canvasPngs.set(c,cpng);
      }
      function drawFallback(){
        if(!liveCanvases.length)return '';
        try{
          var out=document.createElement('canvas');
          out.width=Math.round(W*dpr);
          out.height=Math.round(H*dpr);
          var ctx=out.getContext('2d');
          if(!ctx)return '';
          var bg=document.body?getComputedStyle(document.body).backgroundColor:'';
          if(bg&&bg!=='rgba(0, 0, 0, 0)'&&bg!=='transparent'){ctx.fillStyle=bg;ctx.fillRect(0,0,out.width,out.height);}
          var drew=false;
          for(var j=0;j<liveCanvases.length;j++){
            var cv=liveCanvases[j];
            if(!cv.width||!cv.height)continue;
            var r=cv.getBoundingClientRect();
            if(r.width<=0||r.height<=0)continue;
            try{ctx.drawImage(cv,r.left*dpr,r.top*dpr,r.width*dpr,r.height*dpr);drew=true;}catch(_){}
          }
          return drew?out.toDataURL('image/png'):'';
        }catch(_){return '';}
      }
      try{
        var root=document.documentElement;
        var clone=root.cloneNode(true);
        var copies=clone.querySelectorAll('*');
        var scrollOffsets=[];
        function replaceNode(el,copy,png){
          var rep=document.createElement(png?'img':'div');
          for(var ai=0;ai<copy.attributes.length;ai++){
            var attr=copy.attributes[ai];
            if(attr.name!=='src')rep.setAttribute(attr.name,attr.value);
          }
          var cs=getComputedStyle(el);
          rep.style.width=cs.width;rep.style.height=cs.height;rep.style.display=cs.display;rep.style.objectFit=cs.objectFit;
          if(png){rep.src=png;rep.alt='';}
          copy.replaceWith(rep);
          return rep;
        }
        var originals=root.querySelectorAll('*');
        for(var i=0;i<originals.length;i++){
          var el=originals[i],copy=copies[i];
          if(!copy)continue;
          var tag=el.localName;
          if(tag==='input'){
            if(el.type!=='file')copy.setAttribute('value',el.type==='password'?'•'.repeat(el.value.length):el.value);
            if(el.type==='checkbox'||el.type==='radio')copy.toggleAttribute('checked',el.checked);
          }else if(tag==='textarea'){copy.textContent=el.value;}
          else if(tag==='option'){copy.toggleAttribute('selected',el.selected);}
          else if(tag==='canvas'){copy=replaceNode(el,copy,canvasPngs.get(el)||'');}
          else if(tag==='iframe'||tag==='frame'||tag==='object'||tag==='embed'||tag==='video'){copy=replaceNode(el,copy,'');}
          else if(tag==='script'||tag==='link'||tag==='style'||tag==='source'){copy.remove();continue;}
          if(el.scrollLeft||el.scrollTop)scrollOffsets.push([copy,el.scrollLeft,el.scrollTop]);
        }
        if(root.scrollLeft||root.scrollTop){
          var cb=clone.querySelector('body');
          if(cb)scrollOffsets.push([cb,root.scrollLeft,root.scrollTop]);
        }
        for(var si=0;si<scrollOffsets.length;si++){
          var sCopy=scrollOffsets[si][0],sx=scrollOffsets[si][1],sy=scrollOffsets[si][2];
          for(var sc=0;sc<sCopy.children.length;sc++)sCopy.children[sc].style.translate=(-sx)+'px '+(-sy)+'px';
        }
        var leaving=clone.querySelectorAll('.is-leaving');
        for(var li=0;li<leaving.length;li++)leaving[li].remove();
        clone.style.width=W+'px';clone.style.height=H+'px';clone.style.overflow='hidden';
        var cssParts=[];
        for(var shi=0;shi<document.styleSheets.length;shi++){
          var sheet=document.styleSheets[shi];
          if(sheet.disabled)continue;
          var rules;
          try{rules=Array.prototype.slice.call(sheet.cssRules);}catch(_){continue;}
          var css=rules.map(function(r){return r.cssText;}).join('\\n');
          var media=sheet.media&&sheet.media.mediaText;
          cssParts.push(media&&media!=='all'?'@media '+media+'{'+css+'}':css);
        }
        cssParts.push('*, *::before, *::after { animation: none !important; transition: none !important; }');
        var snapStyle=document.createElement('style');
        snapStyle.textContent=cssParts.join('\\n');
        (clone.querySelector('head')||clone).appendChild(snapStyle);
        var xhtml=new XMLSerializer().serializeToString(clone);
        var svg='<svg xmlns="http://www.w3.org/2000/svg" width="'+W+'" height="'+H+'"><foreignObject width="100%" height="100%">'+xhtml+'</foreignObject></svg>';
        var img=new Image();
        img.onload=function(){
          try{
            var out=document.createElement('canvas');
            out.width=Math.round(W*dpr);
            out.height=Math.round(H*dpr);
            var ctx=out.getContext('2d');
            var bg=document.body?getComputedStyle(document.body).backgroundColor:'';
            if(bg&&bg!=='rgba(0, 0, 0, 0)'&&bg!=='transparent'){ctx.fillStyle=bg;ctx.fillRect(0,0,out.width,out.height);}
            ctx.drawImage(img,0,0,out.width,out.height);
            resolve(out.toDataURL('image/png'));
          }catch(_){resolve(drawFallback());}
        };
        img.onerror=function(){resolve(drawFallback());};
        img.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
      }catch(_){resolve(drawFallback());}
    });
  }
  window.addEventListener('message',function(ev){
    var d=ev&&ev.data;
    if(!d||typeof d!=='object')return;
    if(d.type==='octopus.canvas.capture'&&typeof d.requestId==='string'&&d.requestId){
      if(ev.source&&ev.source!==window.parent)return;
      captureViewport().then(function(png){
        post({type:'octopus.canvas.capture.result',requestId:d.requestId,png:png||''});
      },function(){
        post({type:'octopus.canvas.capture.result',requestId:d.requestId,png:''});
      });
      return;
    }
    if(d.type==='octopus.canvas.data'){
      if('theme' in d)current.theme=d.theme;
      if(d.tokens&&typeof d.tokens==='object'){current.tokens=d.tokens;applyTokens(d.tokens);}
      if('snapshot' in d)current.snapshot=d.snapshot;
      hasData=true;
      notify();
    }else if(d.type==='octopus:init'&&d.payload&&typeof d.payload==='object'){
      var p=d.payload;
      if('theme' in p)current.theme=p.theme;
      if(p.tokens&&typeof p.tokens==='object'){current.tokens=p.tokens;applyTokens(p.tokens);}
      if('snapshot' in p)current.snapshot=p.snapshot;
      else if('data' in p)current.snapshot=p.data;
      hasData=true;
      notify();
    }else if(d.type==='octopus.canvas.call_result'&&typeof d.request_id==='string'){
      var entry=pending[d.request_id];
      if(!entry)return;
      delete pending[d.request_id];
      inFlight=Math.max(0,inFlight-1);
      if(entry.timer)clearTimeout(entry.timer);
      if(d.ok){
        entry.resolve(entry.batch?d.results:d.data);
      }else{
        var errObj=d.error&&typeof d.error==='object'?d.error:{};
        entry.reject(makeErr(errObj.code,errObj.message,errObj.details));
      }
    }
  });
  function startRequest(payload,isBatch,opts){
    return new Promise(function(resolve,reject){
      if(inFlight>=MAX_CONCURRENCY){
        reject(makeErr('CONCURRENCY_LIMIT','单画布并发请求数已达上限（'+MAX_CONCURRENCY+'）'));
        return;
      }
      var rid=nextReqId();
      var timer=0;
      var timeoutMs=opts&&Number(opts.timeoutMs)>0?Number(opts.timeoutMs):0;
      if(timeoutMs>0){
        payload.timeout_ms=timeoutMs;
        timer=setTimeout(function(){
          if(!pending[rid])return;
          delete pending[rid];
          inFlight=Math.max(0,inFlight-1);
          reject(makeErr('TIMEOUT','画布调用超时'));
        },timeoutMs);
      }
      inFlight+=1;
      pending[rid]={resolve:resolve,reject:reject,batch:isBatch,timer:timer};
      payload.request_id=rid;
      payload.canvasId=canvasId;
      payload.version=version;
      post(payload);
    });
  }
  var api={
    canvasId:canvasId,
    version:version,
    mode:mode,
    getData:function(){return current;},
    onData:function(fn){
      if(typeof fn!=='function')return function(){};
      listeners.push(fn);
      if(hasData){try{fn(current);}catch(_){}}
      return function(){
        var idx=listeners.indexOf(fn);
        if(idx>=0)listeners.splice(idx,1);
      };
    },
    send:function(text){
      post({type:'octopus.canvas.send',canvasId:canvasId,text:String(text==null?'':text)});
    },
    action:function(name,payload){
      post({type:'octopus.canvas.action',canvasId:canvasId,action:String(name==null?'':name),payload:payload});
    },
    resize:function(height){
      var h=Math.max(0,Math.round(Number(height)||0));
      post({type:'octopus.canvas.resize',canvasId:canvasId,height:h});
    },
    call:function(cmd,args,opts){
      var name=typeof cmd==='string'?cmd.trim():'';
      if(!name)return Promise.reject(makeErr('INVALID_ARGUMENTS','缺少命令名称'));
      var cleanArgs=args&&typeof args==='object'&&!Array.isArray(args)?args:{};
      return startRequest({type:'octopus.canvas.call',cmd:name,args:cleanArgs},false,opts);
    },
    callBatch:function(items,opts){
      if(!Array.isArray(items)||items.length<1||items.length>BATCH_MAX){
        return Promise.reject(makeErr('INVALID_ARGUMENTS','callBatch 每次须包含 1 至 '+BATCH_MAX+' 条命令'));
      }
      var normalized=[];
      for(var i=0;i<items.length;i++){
        var it=items[i];
        var id=it&&typeof it.id==='string'?it.id.trim():'';
        var name=it&&typeof it.cmd==='string'?it.cmd.trim():'';
        if(!id||!name)return Promise.reject(makeErr('INVALID_ARGUMENTS','callBatch 每项须提供 id 与 cmd'));
        var cleanArgs=it.args&&typeof it.args==='object'&&!Array.isArray(it.args)?it.args:{};
        normalized.push({id:id,cmd:name,args:cleanArgs});
      }
      return startRequest({type:'octopus.canvas.call_batch',items:normalized},true,opts);
    }
  };
  try{Object.defineProperty(window,'octopus',{value:Object.freeze(api),writable:false,configurable:false});}
  catch(_){window.octopus=api;}
  var lastHeight=-1,raf=0;
  function measureAndReport(){
    raf=0;
    var body=document.body,doc=document.documentElement;
    var h=Math.max(body?body.scrollHeight:0,doc?doc.scrollHeight:0);
    if(h>0&&h!==lastHeight){lastHeight=h;api.resize(h);}
  }
  function scheduleReport(){
    if(raf)return;
    raf=(typeof requestAnimationFrame==='function'?requestAnimationFrame:function(cb){return setTimeout(cb,16);})(measureAndReport);
  }
  var lastErrMsg='',lastErrAt=0;
  const sanitizeErr = ${sanitizeCanvasError.toString()};
  function reportRuntimeErr(raw,source){
    var msg=sanitizeErr(raw);
    if(!msg)return;
    var nowMs=Date.now();
    if(msg===lastErrMsg&&nowMs-lastErrAt<1500)return;
    lastErrMsg=msg;
    lastErrAt=nowMs;
    post({type:'octopus.canvas.error',canvasId:canvasId,version:version,message:msg,source:source});
  }
  window.addEventListener('error',function(ev){
    var msg=(ev&&ev.message)||(ev&&ev.error&&ev.error.message)||'Script error';
    reportRuntimeErr(msg,'error');
  });
  window.addEventListener('unhandledrejection',function(ev){
    var r=ev&&ev.reason;
    var msg=(r&&typeof r==='object'&&'message' in r)?r.message:r;
    reportRuntimeErr(msg||'Unhandled promise rejection','unhandledrejection');
  });
  function startObserve(){
    post({type:'octopus.canvas.ready',canvasId:canvasId,version:version,mode:mode});
    scheduleReport();
    if(typeof ResizeObserver==='function'){
      try{
        var ro=new ResizeObserver(scheduleReport);
        if(document.documentElement)ro.observe(document.documentElement);
        if(document.body)ro.observe(document.body);
      }catch(_){}
    }
  }
  if(document.readyState==='loading'){
    document.addEventListener('DOMContentLoaded',startObserve,{once:true});
  }else{
    startObserve();
  }
})();</script>`;
  }

  function buildPrototypeSandboxDoc({ canvasId, version = 1, title = '', kind = 'html', html = '', mode = 'inline' } = {}) {
    const bridgeScript = buildBridgeScript(canvasId, version, mode);
    const safeTitle = esc(title || 'Canvas');
    const raw = String(html ?? '');
    if (kind === 'svg') {
      const pad = mode === 'inline' ? '12px' : '24px';
      return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title><style>html,body{margin:0;padding:${pad};box-sizing:border-box;width:100%;min-height:100%;display:flex;align-items:center;justify-content:center;overflow:auto;background:transparent;}svg{max-width:100%;height:auto;display:block;}</style>${bridgeScript}</head><body>${raw}</body></html>`;
    }
    const trimmed = raw.trimStart();
    if (/^<!doctype\s+html\b/i.test(trimmed) || /^<html\b/i.test(trimmed)) {
      const headMatch = /<head\b[^>]*>/i.exec(raw);
      if (headMatch) {
        const idx = headMatch.index + headMatch[0].length;
        return `${raw.slice(0, idx)}${bridgeScript}${raw.slice(idx)}`;
      }
      const htmlMatch = /<html\b[^>]*>/i.exec(raw);
      if (htmlMatch) {
        const idx = htmlMatch.index + htmlMatch[0].length;
        return `${raw.slice(0, idx)}<head>${bridgeScript}</head>${raw.slice(idx)}`;
      }
      return `${bridgeScript}${raw}`;
    }
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title>${bridgeScript}</head><body>${raw}</body></html>`;
  }

  function kindLabel(kind) {
    return kind === 'svg' ? 'SVG' : 'HTML';
  }

  function frameAttr({ sandboxUrl, srcdoc }) {
    if (typeof srcdoc === 'string') return ` srcdoc="${esc(srcdoc)}"`;
    if (sandboxUrl) return ` src="${esc(sandboxUrl)}"`;
    return '';
  }

  function renderCanvasCard(canvas, { sandboxUrl = '', srcdoc = null } = {}) {
    if (!canvas || !canvas.id) return '';
    const id = String(canvas.id);
    const ver = Number(canvas.version || canvas.current_version) || 1;
    const hasCustomTitle = Boolean(canvas.title);
    const title = String(canvas.title || '画布');
    const kind = kindLabel(canvas.kind);
    const summary = canvas.summary ? `<div class="canvas-card-summary muted small" translate="no">${esc(canvas.summary)}</div>` : '';
    const srcAttr = frameAttr({ sandboxUrl, srcdoc });
    return `<section class="canvas-card" data-canvas-card="${esc(id)}" data-canvas-version="${ver}">
      <div class="canvas-card-head">
        <div class="canvas-card-meta">
          <strong class="canvas-card-title ellip"${hasCustomTitle ? ' translate="no"' : ''}>${esc(title)}</strong>
          <span class="tag" translate="no">v${ver}</span>
          <span class="tag" translate="no">${kind}</span>
        </div>
        <div class="canvas-card-actions">
          <button type="button" class="btn sm primary" data-act="canvas-open" data-canvas-id="${esc(id)}" data-canvas-version="${ver}">${ICONS.open}<span>全屏画布</span></button>
          <button type="button" class="btn sm" data-act="canvas-download" data-canvas-id="${esc(id)}" data-canvas-version="${ver}" aria-label="下载">${ICONS.download}<span>下载</span></button>
        </div>
      </div>
      ${summary}
      <div class="canvas-card-frame-wrap">
        <iframe class="canvas-frame is-inline" sandbox="allow-scripts" referrerpolicy="no-referrer" title="${esc(title)}" data-canvas-frame="inline" data-canvas-id="${esc(id)}" data-canvas-version="${ver}"${srcAttr}></iframe>
      </div>
    </section>`;
  }

  function renderCanvasResourceRow(a, timeHtml, extraMeta = '') {
    const ver = Number(a.version) || 1;
    const fmt = a.canvas_kind === 'svg' ? 'SVG' : 'HTML';
    const chAttr = a.channel ? ` data-channel="${esc(a.channel)}"` : '';
    const attrs = `data-canvas-id="${esc(a.canvas_id)}" data-canvas-version="${ver}"${chAttr}`;
    return `<div class="resource-row is-canvas">
      <button type="button" class="resource-canvas-open" data-act="canvas-open" ${attrs}>
        <div class="resource-title" translate="no">${esc(a.name)}</div>
        <div class="resource-meta">${extraMeta}<span class="tag" translate="no">v${ver}</span><span class="tag" translate="no">${fmt}</span>${timeHtml}</div>
        ${a.snippet ? `<div class="resource-snippet muted" translate="no">${esc(a.snippet)}</div>` : ''}
      </button>
      <button type="button" class="link small" data-act="canvas-download" ${attrs}>下载</button>
    </div>`;
  }

  function renderCanvasStage(canvas, {
    viewingVersion = null,
    showSource = false,
    loading = false,
    error = '',
    busy = false,
    sandboxUrl = '',
    srcdoc = null,
    toast = '',
    entering = false,
    liveFlash = false,
    grants = [],
    grantsOpen = false,
    pinned = undefined,
    runtimeError = '',
    readOnly = false,
    lang = null,
  } = {}) {
    const id = canvas?.id ? String(canvas.id) : '';
    const currentVer = Number(canvas?.current_version) || 1;
    const ver = Number(viewingVersion || canvas?.version || currentVer) || 1;
    const isPinned = pinned !== undefined ? Boolean(pinned) : Boolean(canvas?.pinned);
    const safeRuntimeErr = sanitizeCanvasError(runtimeError);
    const versions = Array.isArray(canvas?.versions) && canvas.versions.length
      ? canvas.versions
      : [{ version: ver, title: canvas?.title || '', summary: canvas?.summary || '' }];
    const activeVerMeta = versions.find(v => Number(v.version) === ver) || canvas || {};
    const customTitle = activeVerMeta.title || canvas?.title || '';
    const title = String(customTitle || '画布');
    const kind = kindLabel(canvas?.kind);
    const isHistory = Boolean(canvas && ver !== currentVer);
    const dis = busy ? ' disabled' : '';
    const activeGrants = Array.isArray(grants) ? grants.filter(g => g && !g.revoked_at && g.scope === 'canvas_version') : [];
    const grantsBar = grantsOpen
      ? `<div class="canvas-grants-bar" role="region" aria-label="画布授权">${activeGrants.length
        ? `<ul class="canvas-grants-list">${activeGrants.map(g => `<li class="canvas-grant-item"><code translate="no">${esc(g.cmd)}</code>${g.target ? `<code class="muted" translate="no">${esc(g.target)}</code>` : ''}<span class="tag" translate="no">v${Number(g.canvas_version) || ver}</span><button type="button" class="btn sm danger" data-act="canvas-grant-revoke" data-grant-id="${esc(g.id)}"${dis}>撤销</button></li>`).join('')}</ul>`
        : '<span class="muted small">暂无版本授权</span>'}</div>`
      : '';

    const activeLang = lang || (typeof document !== 'undefined' ? document.documentElement?.lang : '') || 'zh';
    const currentLabel = window.OCTO_I18N?.tr?.('当前', activeLang) || '当前';
    const versionOpts = versions
      .slice()
      .sort((a, b) => Number(b.version) - Number(a.version))
      .map(v => {
        const vn = Number(v.version);
        const curMark = vn === currentVer ? ` (${currentLabel})` : '';
        const rawSum = String(v.summary || '').trim().replace(/\s+/g, ' ');
        const shortSum = rawSum.length > 24 ? `${rawSum.slice(0, 24)}…` : rawSum;
        const sumPart = shortSum ? ` — ${shortSum}` : '';
        return `<option value="${vn}"${vn === ver ? ' selected' : ''} translate="no">v${vn}${esc(curMark)}${esc(sumPart)}</option>`;
      })
      .join('');

    let bodyHtml = '';
    if (loading) {
      bodyHtml = '<div class="canvas-stage-state"><div class="skeleton" role="status" aria-label="正在加载"><span></span><span></span><span></span><span></span><span></span></div></div>';
    } else if (error) {
      bodyHtml = `<div class="canvas-stage-state"><div class="empty" role="alert"><h2>无法加载画布</h2><p translate="no">${esc(error)}</p><button type="button" class="btn sm" data-act="canvas-retry">重试</button></div></div>`;
    } else if (showSource) {
      bodyHtml = `<div class="canvas-source-wrap"><pre class="canvas-source"><code translate="no">${esc(canvas?.html ?? '')}</code></pre></div>`;
    } else {
      const srcAttr = frameAttr({ sandboxUrl, srcdoc });
      bodyHtml = `<iframe class="canvas-frame is-full" sandbox="allow-scripts" referrerpolicy="no-referrer" title="${esc(title)}" data-canvas-frame="full" data-canvas-id="${esc(id)}" data-canvas-version="${ver}"${srcAttr}></iframe>`;
    }

    return `<section id="canvas-stage" class="canvas-stage${entering ? ' is-entering' : ''}${liveFlash ? ' is-live-flash' : ''}" data-canvas-id="${esc(id)}" data-canvas-version="${ver}" aria-label="画布">
      <header class="canvas-stage-head">
        <div class="canvas-stage-left">
          <button type="button" class="icon" data-act="canvas-close" aria-label="关闭画布" title="关闭画布">${ICONS.back}</button>
          <div class="canvas-stage-meta">
            <div class="canvas-stage-title-row">
              <h2 class="canvas-stage-title ellip"${customTitle ? ' translate="no"' : ''}>${esc(title)}</h2>
              <span class="tag canvas-live-ver" translate="no">v${ver}</span>
              <span class="tag" translate="no">${kind}</span>
            </div>
          </div>
        </div>
        <div class="canvas-stage-actions">
          ${canvas ? `<select class="sel sm canvas-ver-sel" data-act="canvas-version-select" aria-label="画布版本"${dis}>${versionOpts}</select>` : ''}
          ${isHistory && !readOnly ? `<button type="button" class="btn sm primary" data-act="canvas-restore" data-canvas-id="${esc(id)}" data-canvas-version="${ver}"${dis}>${ICONS.restore}<span>恢复此版本</span></button>` : ''}
          ${canvas && !readOnly ? `<button type="button" class="btn sm${isPinned ? ' is-active' : ''}" data-act="canvas-pin" data-canvas-id="${esc(id)}" data-pinned="${isPinned ? '1' : '0'}" aria-pressed="${isPinned ? 'true' : 'false'}"${dis}>${ICONS.pin}<span>${isPinned ? '取消固定' : '固定'}</span></button>` : ''}
          ${canvas && !readOnly ? `<button type="button" class="btn sm${safeRuntimeErr ? ' danger' : ''}" data-act="canvas-fix" data-canvas-id="${esc(id)}" data-canvas-version="${ver}"${dis}>${ICONS.fix}<span>${safeRuntimeErr ? '修复异常' : '请 Agent 修复'}</span></button>` : ''}
          ${canvas && !readOnly ? `<button type="button" class="btn sm${grantsOpen ? ' is-active' : ''}" data-act="canvas-grants-toggle" aria-expanded="${grantsOpen ? 'true' : 'false'}"${dis}>${ICONS.shield}<span>授权</span>${activeGrants.length ? `<span class="count" translate="no">${activeGrants.length}</span>` : ''}</button>` : ''}
          ${canvas ? `<button type="button" class="btn sm${showSource ? ' is-active' : ''}" data-act="canvas-toggle-source" aria-pressed="${showSource ? 'true' : 'false'}"${dis}>${showSource ? ICONS.preview : ICONS.code}<span>${showSource ? '预览' : '源码'}</span></button>` : ''}
          ${canvas ? `<button type="button" class="btn sm" data-act="canvas-download" data-canvas-id="${esc(id)}" data-canvas-version="${ver}"${dis}>${ICONS.download}<span>下载</span></button>` : ''}
        </div>
      </header>
      ${readOnly ? '' : grantsBar}
      ${safeRuntimeErr ? `<div class="canvas-stage-errbar" role="alert"><span class="canvas-stage-errtext ellip" translate="no">${esc(safeRuntimeErr)}</span>${readOnly ? '' : `<button type="button" class="btn sm primary" data-act="canvas-fix" data-canvas-id="${esc(id)}" data-canvas-version="${ver}"${dis}>请 Agent 修复</button>`}</div>` : ''}
      ${toast ? `<div class="canvas-stage-toast" role="status">${esc(toast)}</div>` : ''}
      <div class="canvas-stage-body">${bodyHtml}</div>
    </section>`;
  }

  function renderCanvasMenu(canvases, { open = false, activeId = '', entering = false } = {}) {
    if (!Array.isArray(canvases) || !canvases.length) return '';
    const items = canvases.map(c => {
      const id = String(c.id);
      const ver = Number(c.current_version || c.version) || 1;
      const isActive = activeId && activeId === id;
      return `<li><button type="button" class="canvas-menu-item${isActive ? ' is-active' : ''}" data-act="canvas-open" data-canvas-id="${esc(id)}" data-canvas-version="${ver}">
        <span class="canvas-menu-title ellip"${c.title ? ' translate="no"' : ''}>${esc(c.title || '画布')}</span>
        <span class="canvas-menu-tags"><span class="tag" translate="no">v${ver}</span><span class="tag" translate="no">${kindLabel(c.kind)}</span></span>
      </button></li>`;
    }).join('');
    return `<div class="canvas-menu-wrap">
      <button type="button" class="btn sm canvas-menu-btn" id="canvas-menu-btn" data-act="canvas-menu" aria-expanded="${open ? 'true' : 'false'}" aria-controls="canvas-menu-pop">${ICONS.layers}<span>画布</span><span class="count" translate="no">${canvases.length}</span></button>
      ${open ? `<div class="canvas-menu-pop${entering ? ' is-entering' : ''}" id="canvas-menu-pop" role="menu"><ul>${items}</ul></div>` : ''}
    </div>`;
  }

  function readHostTheme(doc = typeof document !== 'undefined' ? document : null) {
    const tokens = {};
    let theme = 'light';
    try {
      const root = doc?.documentElement;
      if (root) {
        theme = root.getAttribute?.('data-theme') === 'dark' ? 'dark' : 'light';
        const cs = typeof getComputedStyle === 'function' ? getComputedStyle(root) : null;
        if (cs) {
          for (const k of ['--bg', '--surface', '--sunken', '--raised', '--line', '--line-strong', '--ink', '--muted', '--accent', '--accent-soft', '--accent-text', '--ok', '--warn', '--bad', '--r-sm', '--r-md', '--r-lg']) {
            const v = cs.getPropertyValue(k)?.trim();
            if (v) tokens[k] = v;
          }
        }
      }
    } catch { /* ignore */ }
    return { theme, tokens };
  }

  function formatActionMessage({ title, action, payload }) {
    const label = title ? `[画布交互 · ${title}]` : '[画布交互]';
    let detail = '';
    if (payload !== undefined && payload !== null && payload !== '') {
      try {
        const str = typeof payload === 'string' ? payload : JSON.stringify(payload);
        detail = str ? `: ${str.slice(0, 600)}` : '';
      } catch { detail = ''; }
    }
    return `${label} ${action}${detail}`.slice(0, SEND_MAX_LEN);
  }

  function createCanvasBridge({
    win = typeof window !== 'undefined' ? window : null,
    doc = typeof document !== 'undefined' ? document : null,
    getMeta = null,
    getSnapshot = null,
    getTheme = null,
    onSend = null,
    onAction = null,
    onResize = null,
    onCall = null,
    onError = null,
    now = () => Date.now(),
  } = {}) {
    const frames = new Set();
    const lastSentAt = new Map();
    const inFlightByCanvas = new Map();
    const runningCalls = new Set();
    const pendingQueue = [];
    let attached = false;

    function createAbortController() {
      const AC = win?.AbortController || (typeof AbortController === 'function' ? AbortController : null);
      if (AC) return new AC();
      const listeners = new Set();
      const signal = {
        aborted: false,
        addEventListener(t, fn) { if (t === 'abort') listeners.add(fn); },
        removeEventListener(t, fn) { if (t === 'abort') listeners.delete(fn); },
      };
      return {
        signal,
        abort() {
          if (signal.aborted) return;
          signal.aborted = true;
          for (const fn of [...listeners]) { try { fn(); } catch { /* ignore */ } }
          listeners.clear();
        },
      };
    }

    function releaseCanvasSlot(canvasId) {
      const cur = (inFlightByCanvas.get(canvasId) || 1) - 1;
      if (cur <= 0) inFlightByCanvas.delete(canvasId);
      else inFlightByCanvas.set(canvasId, cur);
    }

    function drainQueue() {
      while (runningCalls.size < CANVAS_GLOBAL_MAX_INFLIGHT && pendingQueue.length > 0) {
        const next = pendingQueue.shift();
        if (next && !next.settled) runCall(next);
      }
    }

    function finishCall(record, replyPayload) {
      if (record.settled) return;
      record.settled = true;
      if (record.timer) {
        clearTimeout(record.timer);
        record.timer = 0;
      }
      const qIdx = pendingQueue.indexOf(record);
      if (qIdx >= 0) pendingQueue.splice(qIdx, 1);
      const wasRunning = runningCalls.delete(record);
      releaseCanvasSlot(record.canvasId);
      if (replyPayload) record.reply(replyPayload);
      if (wasRunning) drainQueue();
    }

    function cancelCall(record, code, message) {
      if (record.settled) return;
      try { record.ac.abort(); } catch { /* ignore */ }
      finishCall(record, code ? { ok: false, error: { code, message } } : null);
    }

    function runCall(record) {
      if (record.settled) return;
      runningCalls.add(record);
      Promise.resolve()
        .then(() => onCall({
          canvasId: record.canvasId,
          version: record.version,
          requestId: record.requestId,
          ...record.reqPayload,
          frame: record.frame,
          signal: record.ac.signal,
          timeoutMs: record.timeoutMs,
        }))
        .then(res => {
          if (record.settled) return;
          if (res && typeof res === 'object' && 'ok' in res) finishCall(record, res);
          else finishCall(record, record.isBatch ? { ok: true, results: res } : { ok: true, data: res });
        })
        .catch(err => {
          if (record.settled) return;
          finishCall(record, {
            ok: false,
            error: {
              code: (err && typeof err.code === 'string' && err.code) || 'EXECUTION_FAILED',
              message: (err && typeof err.message === 'string' && err.message) || '画布调用失败',
            },
          });
        });
    }

    function abortCanvas(canvasId) {
      for (const rec of [...pendingQueue]) {
        if (canvasId === undefined || rec.canvasId === canvasId) {
          cancelCall(rec, 'ABORTED', '画布已关闭，调用已取消');
        }
      }
      for (const rec of [...runningCalls]) {
        if (canvasId === undefined || rec.canvasId === canvasId) {
          cancelCall(rec, 'ABORTED', '画布已关闭，调用已取消');
        }
      }
    }

    function pruneDisconnected() {
      for (const f of [...frames]) {
        if (f.isConnected === false) {
          frames.delete(f);
          for (const rec of [...pendingQueue]) {
            if (rec.frame === f) cancelCall(rec, null, '');
          }
          for (const rec of [...runningCalls]) {
            if (rec.frame === f) cancelCall(rec, null, '');
          }
        }
      }
    }

    function matchFrame(source) {
      if (!source) return null;
      pruneDisconnected();
      for (const f of frames) {
        if (f.contentWindow && f.contentWindow === source) return f;
      }
      if (doc?.querySelectorAll) {
        const live = doc.querySelectorAll('iframe.canvas-frame');
        for (const f of live) {
          frames.add(f);
          if (f.contentWindow && f.contentWindow === source) return f;
        }
      }
      return null;
    }

    function sendDataToFrame(frame) {
      if (!frame?.contentWindow?.postMessage) return;
      const canvasId = frame.dataset?.canvasId || frame.getAttribute?.('data-canvas-id') || '';
      const meta = typeof getMeta === 'function' ? getMeta(canvasId) : null;
      const allowed = Array.isArray(meta?.data_sources) ? meta.data_sources : [];
      const snapshot = typeof getSnapshot === 'function' ? getSnapshot(canvasId, allowed) : {};
      const themeInfo = typeof getTheme === 'function' ? getTheme() : readHostTheme(doc);
      try {
        frame.contentWindow.postMessage({
          type: 'octopus.canvas.data',
          theme: themeInfo?.theme ?? 'light',
          tokens: themeInfo?.tokens ?? {},
          snapshot: snapshot ?? {},
        }, '*');
      } catch { /* ignore */ }
    }

    function isThrottled(canvasId) {
      const t = Number(now()) || 0;
      const prev = lastSentAt.get(canvasId) ?? -Infinity;
      if (t - prev < SEND_THROTTLE_MS) return true;
      lastSentAt.set(canvasId, t);
      return false;
    }

    function handleMessage(ev) {
      const d = ev?.data;
      if (!d || typeof d !== 'object' || typeof d.type !== 'string' || !d.type.startsWith('octopus.canvas.')) return;
      const frame = matchFrame(ev.source);
      if (!frame) return;
      const canvasId = frame.dataset?.canvasId || frame.getAttribute?.('data-canvas-id') || '';
      const mode = frame.dataset?.canvasFrame || frame.getAttribute?.('data-canvas-frame') || 'inline';

      if (d.type === 'octopus.canvas.ready') {
        sendDataToFrame(frame);
        return;
      }
      if (d.type === 'octopus.canvas.resize') {
        const rawH = Number(d.height);
        if (!Number.isFinite(rawH) || rawH <= 0) return;
        const clamped = Math.round(clampNum(rawH, INLINE_MIN_H, INLINE_MAX_H));
        if (mode === 'inline') {
          frame.style?.setProperty?.('--canvas-inline-h', `${clamped}px`);
          frame.setAttribute?.('data-canvas-height', String(clamped));
        }
        onResize?.({ canvasId, mode, height: clamped, frame });
        return;
      }
      if (d.type === 'octopus.canvas.send') {
        const text = typeof d.text === 'string' ? d.text.trim() : '';
        if (!text || text.length > SEND_MAX_LEN) return;
        if (isThrottled(canvasId)) return;
        onSend?.({ canvasId, text });
        return;
      }
      if (d.type === 'octopus.canvas.action') {
        const action = typeof d.action === 'string' ? d.action.trim() : '';
        if (!action || action.length > ACTION_NAME_MAX) return;
        if (isThrottled(canvasId)) return;
        const meta = typeof getMeta === 'function' ? getMeta(canvasId) : null;
        const formatted = formatActionMessage({ title: meta?.title || '', action, payload: d.payload });
        onAction?.({ canvasId, action, payload: d.payload, formatted });
        return;
      }
      if (d.type === 'octopus.canvas.error') {
        const message = sanitizeCanvasError(d.message);
        if (!message) return;
        const version = Number(frame.dataset?.canvasVersion || frame.getAttribute?.('data-canvas-version') || d.version) || 1;
        const source = d.source === 'unhandledrejection' ? 'unhandledrejection' : 'error';
        onError?.({ canvasId, version, message, source, frame });
        return;
      }
      if (d.type === 'octopus.canvas.call' || d.type === 'octopus.canvas.call_batch') {
        const requestId = typeof d.request_id === 'string' ? d.request_id.trim().slice(0, 128) : '';
        if (!requestId) return;
        const reply = payload => {
          if (frame.isConnected === false || !frame.contentWindow?.postMessage) return;
          try {
            frame.contentWindow.postMessage({
              type: 'octopus.canvas.call_result',
              canvasId,
              request_id: requestId,
              ...payload,
            }, '*');
          } catch { /* ignore */ }
        };
        if (typeof onCall !== 'function') {
          reply({ ok: false, error: { code: 'FORBIDDEN', message: '当前环境不支持画布直调' } });
          return;
        }
        const isBatch = d.type === 'octopus.canvas.call_batch';
        let reqPayload;
        if (isBatch) {
          if (!Array.isArray(d.items) || d.items.length < 1 || d.items.length > CANVAS_BATCH_MAX) {
            reply({ ok: false, error: { code: 'INVALID_ARGUMENTS', message: `callBatch 每次须包含 1 至 ${CANVAS_BATCH_MAX} 条命令` } });
            return;
          }
          const items = [];
          for (const it of d.items) {
            const id = typeof it?.id === 'string' ? it.id.trim() : '';
            const cmd = typeof it?.cmd === 'string' ? it.cmd.trim() : '';
            if (!id || !cmd) {
              reply({ ok: false, error: { code: 'INVALID_ARGUMENTS', message: 'callBatch 每项须提供 id 与 cmd' } });
              return;
            }
            const args = it.args && typeof it.args === 'object' && !Array.isArray(it.args) ? it.args : {};
            items.push({ id, cmd, args });
          }
          reqPayload = { mode: 'batch', items };
        } else {
          const cmd = typeof d.cmd === 'string' ? d.cmd.trim() : '';
          if (!cmd) {
            reply({ ok: false, error: { code: 'INVALID_ARGUMENTS', message: '缺少命令名称' } });
            return;
          }
          const args = d.args && typeof d.args === 'object' && !Array.isArray(d.args) ? d.args : {};
          reqPayload = { mode: 'single', cmd, args };
        }
        const active = inFlightByCanvas.get(canvasId) || 0;
        if (active >= CANVAS_MAX_CONCURRENCY) {
          reply({ ok: false, error: { code: 'CONCURRENCY_LIMIT', message: `单画布并发请求数已达上限（${CANVAS_MAX_CONCURRENCY}）` } });
          return;
        }
        const version = Number(frame.dataset?.canvasVersion || frame.getAttribute?.('data-canvas-version')) || 1;
        const timeoutMs = Number(d.timeout_ms) > 0 ? Math.min(Math.round(Number(d.timeout_ms)), 600000) : 0;
        const ac = createAbortController();
        inFlightByCanvas.set(canvasId, active + 1);
        const record = {
          canvasId,
          version,
          requestId,
          reqPayload,
          isBatch,
          frame,
          reply,
          ac,
          timeoutMs,
          timer: 0,
          settled: false,
        };
        if (timeoutMs > 0) {
          record.timer = setTimeout(() => {
            cancelCall(record, 'TIMEOUT', '画布调用超时');
          }, timeoutMs);
        }
        if (runningCalls.size < CANVAS_GLOBAL_MAX_INFLIGHT) {
          runCall(record);
        } else {
          pendingQueue.push(record);
        }
      }
    }

    function attach() {
      if (attached || !win?.addEventListener) return;
      attached = true;
      win.addEventListener('message', handleMessage);
    }

    function syncFrames(rootEl = doc) {
      attach();
      pruneDisconnected();
      if (!rootEl?.querySelectorAll) return;
      const list = rootEl.querySelectorAll('iframe.canvas-frame');
      for (const f of list) frames.add(f);
    }

    function pushTheme(rootEl = doc) {
      syncFrames(rootEl);
      for (const f of frames) sendDataToFrame(f);
    }

    function destroy() {
      abortCanvas();
      if (attached && win?.removeEventListener) {
        win.removeEventListener('message', handleMessage);
      }
      attached = false;
      frames.clear();
      lastSentAt.clear();
      inFlightByCanvas.clear();
    }

    attach();
    return { syncFrames, pushTheme, sendDataToFrame, abortCanvas, destroy, handleMessage };
  }

  function downloadBlob({ title = 'canvas', kind = 'html', version = 1, html = '' } = {}) {
    if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof document === 'undefined') return false;
    const ext = kind === 'svg' ? 'svg' : 'html';
    const mime = kind === 'svg' ? 'image/svg+xml;charset=utf-8' : 'text/html;charset=utf-8';
    const safeName = String(title || 'canvas').replace(/[^a-zA-Z0-9一-龥_-]+/g, '-').replace(/^-+|-+$/g, '') || 'canvas';
    const blob = new Blob([String(html ?? '')], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeName}-v${Number(version) || 1}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  }

  return {
    INLINE_MIN_H,
    INLINE_MAX_H,
    SEND_MAX_LEN,
    SEND_THROTTLE_MS,
    CANVAS_MAX_CONCURRENCY,
    CANVAS_GLOBAL_MAX_INFLIGHT,
    CANVAS_BATCH_MAX,
    ICONS,
    buildBridgeScript,
    buildPrototypeSandboxDoc,
    renderCanvasCard,
    renderCanvasStage,
    renderCanvasResourceRow,
    renderCanvasMenu,
    readHostTheme,
    formatActionMessage,
    formatFixMessage,
    sanitizeCanvasError,
    createCanvasBridge,
    downloadBlob,
  };
})();
