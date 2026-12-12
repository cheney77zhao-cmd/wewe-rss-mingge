(() => {
'use strict';
if (window.WeWeArticleTasks) return;
const API='/api/article-tasks';
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const today=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
function monthsBefore(value,n){const [y,m,d]=value.split('-').map(Number);const x=new Date(Date.UTC(y,m-1-n,1));const last=new Date(Date.UTC(x.getUTCFullYear(),x.getUTCMonth()+1,0)).getUTCDate();x.setUTCDate(Math.min(d,last));return x.toISOString().slice(0,10);}
async function api(path='',body){
 const r=await fetch(API+path,{method:body?'POST':'GET',headers:{Authorization:localStorage.getItem('authCode')||'','Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
 if(!r.ok){const j=await r.json().catch(()=>({}));throw Error(j.error||'暂时无法连接，请稍后刷新');}
 return r.json();
}
function bubble(text){let e=document.getElementById('wat-toast');if(e)e.remove();e=document.createElement('div');e.id='wat-toast';e.setAttribute('role','status');e.textContent=text;document.body.append(e);setTimeout(()=>e.remove(),3000);}
function open(feedId){
 document.getElementById('wat-modal')?.remove();
 const end=today();const wrap=document.createElement('div');wrap.id='wat-modal';wrap.className='wat-mask';
 wrap.innerHTML='<section class="wat-modal" role="dialog" aria-modal="true" aria-labelledby="wat-modal-title"><header><h2 id="wat-modal-title">获取文章</h2><button class="wat-icon" data-close aria-label="关闭">×</button></header><form id="wat-form"><label>公众号<select id="wat-feed" required aria-label="公众号"><option value="">正在加载…</option></select></label><div class="wat-quick" role="group" aria-label="快捷日期范围">'+[[1,'近1个月'],[3,'近3个月'],[6,'近半年'],[12,'近一年']].map(([n,s])=>'<button type="button" data-months="'+n+'" class="'+(n===1?'active':'')+'">'+s+'</button>').join('')+'</div><div class="wat-dates"><label>开始日期<input id="wat-start" aria-label="开始日期" type="date" value="'+monthsBefore(end,1)+'" required></label><span>—</span><label>结束日期<input id="wat-end" aria-label="结束日期" type="date" value="'+end+'" max="'+end+'" required></label></div><p class="wat-muted">可自选日期，最长一年。</p><p id="wat-error" role="alert"></p><footer><button type="button" data-close>取消</button><button type="submit" class="wat-primary" id="wat-create">创建任务</button></footer></form></section>';
 document.body.append(wrap);const previousFocus=document.activeElement;
 const close=()=>{wrap.remove();document.removeEventListener('keydown',key);previousFocus?.focus();};
 const key=e=>{if(e.key==='Escape')close();if(e.key==='Tab'){const focusable=[...wrap.querySelectorAll('button,input,select')].filter(x=>!x.disabled);if(e.shiftKey&&document.activeElement===focusable[0]){e.preventDefault();focusable.at(-1).focus();}else if(!e.shiftKey&&document.activeElement===focusable.at(-1)){e.preventDefault();focusable[0].focus();}}};document.addEventListener('keydown',key);
 wrap.addEventListener('click',e=>{if(e.target===wrap||e.target.closest('[data-close]'))close();const b=e.target.closest('[data-months]');if(b){wrap.querySelector('#wat-start').value=monthsBefore(wrap.querySelector('#wat-end').value||end,Number(b.dataset.months));wrap.querySelectorAll('[data-months]').forEach(x=>x.classList.toggle('active',x===b));}});
 const start=wrap.querySelector('#wat-start'),finish=wrap.querySelector('#wat-end');
 const bounds=()=>{start.min=monthsBefore(finish.value||end,12);start.max=finish.value||end;};bounds();
 [start,finish].forEach(x=>x.addEventListener('input',()=>{wrap.querySelectorAll('[data-months]').forEach(x=>x.classList.remove('active'));bounds();}));
 wrap.querySelector('form').addEventListener('submit',async e=>{
  e.preventDefault();const error=wrap.querySelector('#wat-error');error.textContent='';
  if(!start.value||!finish.value||start.value>finish.value||start.value<monthsBefore(finish.value,12)||finish.value>end){error.textContent='请选择不超过一年的有效日期范围';return;}
  const button=wrap.querySelector('#wat-create');button.disabled=true;button.textContent='正在创建…';
  try{await api('',{mpId:wrap.querySelector('#wat-feed').value,start:start.value,end:finish.value});close();location.href='/dash/tasks';}
  catch(e){error.textContent=e.message;button.disabled=false;button.textContent='创建任务';}
 });
 api('/feeds').then(rows=>{const select=wrap.querySelector('#wat-feed');select.innerHTML='<option value="">请选择公众号</option>'+rows.map(x=>'<option value="'+esc(x.id)+'">'+esc(x.name)+'</option>').join('');if(rows.some(x=>x.id===feedId))select.value=feedId;select.focus();}).catch(e=>{wrap.querySelector('#wat-error').textContent=e.message;});
 wrap.querySelector('[data-close]').focus();
}
window.WeWeArticleTasks={open};
function install(){
 // Compatibility adapter for already-built deployments; source builds have a native button.
 for(const e of document.querySelectorAll('a,button'))if(e.textContent.trim()==='获取历史文章'){e.dataset.watAcquire='1';e.textContent='获取文章';e.removeAttribute('aria-disabled');}
 const originalTask=[...document.querySelectorAll('nav a')].find(x=>x.textContent.trim()==='任务');
 if(originalTask)originalTask.dataset.watTasklink='1';
 if(/\/dash\/feeds\/MP_WXS_/.test(location.pathname)&&!document.querySelector('[data-wat-acquire]')){
  const refresh=[...document.querySelectorAll('a')].find(x=>x.textContent.trim()==='立即更新');
  if(refresh){
   const link=document.createElement('a');link.href='#';link.dataset.watAcquire='1';link.textContent='获取文章';link.className=refresh.className;link.style.marginLeft='14px';refresh.after(link);
  }
 }
 const a=[...document.querySelectorAll('nav a')].find(x=>x.textContent.trim()==='账号管理');
 if(a&&!document.querySelector('nav [data-wat-tasklink]')){
  const li=document.createElement('li');li.className=a.closest('li')?.className||'';const link=document.createElement('a');link.href='/dash/tasks';link.dataset.watTasklink='1';link.textContent='任务';link.className=a.className;li.append(link);a.closest('li')?.after(li);
 }
 if(a&&!document.querySelector('.wat-mobile-tasks')){
  const link=document.createElement('a');link.className='wat-mobile-tasks';link.href='/dash/tasks';link.textContent='任务';document.body.append(link);
 }
}
document.addEventListener('click',e=>{
 const button=e.target.closest('[data-wat-acquire]');
 if(button){e.preventDefault();e.stopImmediatePropagation();open(decodeURIComponent(location.pathname.split('/').filter(Boolean).at(-1)||''));}
},true);
let scheduled=false;
new MutationObserver(()=>{if(scheduled)return;scheduled=true;requestAnimationFrame(()=>{scheduled=false;install();});}).observe(document.documentElement,{childList:true,subtree:true});
install();
if(!/^\/dash\/tasks\/?$/.test(location.pathname))return;
document.body.classList.add('wat-page');
const page=document.createElement('div');page.id='wat-page';
page.innerHTML='<header class="wat-nav"><a class="wat-brand" href="/dash/feeds">🟢 WeWe RSS</a><nav><a href="/dash/feeds">公众号源</a><a href="/dash/accounts">账号管理</a><a href="/dash/tasks" class="active" data-wat-tasklink>任务</a></nav></header><main class="wat-work"><div class="wat-page-heading"><div><h1>任务</h1><p class="wat-muted">获取文章正文，随时停止并下载已保存文章。</p></div><button id="wat-new" class="wat-primary">获取文章 ＋</button></div><p id="wat-page-error" role="alert"></p><div id="wat-tasks" aria-live="polite"><div class="wat-empty">正在加载任务…</div></div></main>';
document.body.append(page);page.querySelector('#wat-new').onclick=()=>open();
const labels={queued:'等待中',running:'获取中',paused:'已暂停',cancelled:'已停止',completed:'已完成',completed_with_errors:'部分完成'};
let busy=false;
const downloading=new Set();
async function refresh(){
 if(busy||document.hidden)return;busy=true;
 try{
  const tasks=await api();page.querySelector('#wat-page-error').textContent='';
  page.querySelector('#wat-tasks').innerHTML=tasks.length?tasks.map(t=>{
   const completed=t.status.startsWith('completed');
   const downloadable=t.can_download??(t.saved>0&&['paused','cancelled','completed','completed_with_errors'].includes(t.status));
   return '<article class="wat-card"><div class="wat-card-top"><h2>'+esc(t.feed)+'</h2><span class="wat-status '+esc(t.status)+'">'+esc(labels[t.status]||t.status)+'</span></div><p class="wat-range">'+esc(t.start)+' — '+esc(t.end)+'</p><p class="wat-message">'+esc(t.message)+'</p><div class="wat-card-bottom"><span class="wat-muted">已保存 '+t.saved+' / '+t.total+' 篇'+(t.failed?' · 未成功 '+t.failed+' 篇':'')+'</span><div class="wat-actions">'+(downloadable?'<button class="wat-primary" data-download="'+t.id+'"'+(downloading.has(t.id)?' disabled':'')+'>'+(downloading.has(t.id)?'正在打包…':completed?'下载文章':'下载已保存文章')+'</button>':'')+(['paused','cancelled','completed_with_errors'].includes(t.status)?'<button data-resume="'+t.id+'">继续获取</button>':'')+(['queued','running','paused'].includes(t.status)?'<button class="wat-text" data-cancel="'+t.id+'">停止</button>':'')+'</div></div></article>';
  }).join(''):'<div class="wat-empty">还没有任务<br><span class="wat-muted">选择公众号和日期，创建第一个文章采集任务。</span></div>';
 }catch(e){const error=page.querySelector('#wat-page-error');error.textContent=e.message;if(e.message.includes('授权')){const link=document.createElement('a');link.href='/dash/login';link.textContent=' 重新授权';error.append(link);}}
 finally{busy=false;}
}
page.addEventListener('click',async e=>{
 const b=e.target.closest('[data-download],[data-resume],[data-cancel]');if(!b)return;if(b.dataset.download&&downloading.has(b.dataset.download))return;b.disabled=true;
 try{
  if(b.dataset.download){
   downloading.add(b.dataset.download);b.textContent='正在打包…';
   const r=await fetch(API+'/'+b.dataset.download+'/download',{headers:{Authorization:localStorage.getItem('authCode')||''}});
   if(!r.ok){const j=await r.json();throw Error(j.error||'下载暂不可用');}
   const blob=await r.blob();const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;
   const filename=r.headers.get('Content-Disposition')?.match(/filename\*=UTF-8''([^;]+)/)?.[1];a.download=filename?decodeURIComponent(filename):'文章合集.zip';a.click();setTimeout(()=>URL.revokeObjectURL(url),10000);bubble('下载已开始');
  }else{await api('/'+(b.dataset.resume||b.dataset.cancel)+'/'+(b.dataset.resume?'resume':'cancel'),{});await refresh();}
 }catch(e){bubble(e.message);}finally{if(b.dataset.download){downloading.delete(b.dataset.download);await refresh();}b.disabled=false;}
});
refresh();setInterval(refresh,4000);document.addEventListener('visibilitychange',refresh);
})();