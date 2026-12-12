#!/usr/bin/env python3
"""Durable, single-worker article acquisition. Uses the existing relay and never clears risk cooldowns."""
import base64,shutil,calendar,contextlib,csv,datetime as dt,hashlib,hmac,html,io,json,os,re,sqlite3,threading,time,urllib.error,urllib.parse,urllib.request,uuid,zipfile
from html.parser import HTMLParser
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from pathlib import Path
from zoneinfo import ZoneInfo
TZ=dt.timezone(dt.timedelta(hours=8))
ROOT=Path(os.environ.get('TASK_DATA','/data'));ROOT.mkdir(parents=True,exist_ok=True)
META=Path(os.environ.get('WEWE_DB','/wewe/wewe-rss.db'))
PAUSE_FILE=META.with_name('original-link-resolution.paused')
RELAY=os.environ.get('PLATFORM_URL','http://wewe-platform-local:8090').rstrip('/')
AUTH=os.environ.get('AUTH_CODE','')
DB=ROOT/'tasks.sqlite3'
GAP=max(2.5,float(os.environ.get('TASK_REQUEST_INTERVAL','3')))
WAKE=threading.Event()
BUNDLE_LOCK=threading.Lock()
class Pause(Exception):pass
def now():return dt.datetime.now(TZ).isoformat()
def year_before(d):
 try:return d.replace(year=d.year-1)
 except ValueError:return d.replace(year=d.year-1,day=28)
def validate_dates(start,end):
 try:a,b=dt.date.fromisoformat(start),dt.date.fromisoformat(end)
 except (TypeError,ValueError):raise ValueError('请选择有效的起止日期')
 if a>b:raise ValueError('开始日期不能晚于结束日期')
 if b>dt.datetime.now(TZ).date():raise ValueError('结束日期不能超过今天')
 if a<year_before(b):raise ValueError('日期范围最长为一年')
 return a,b
def conn():
 c=sqlite3.connect(DB,timeout=20);c.row_factory=sqlite3.Row;c.execute('PRAGMA busy_timeout=20000');return c
@contextlib.contextmanager
def store():
 c=conn()
 try:
  with c:yield c
 finally:c.close()
def init():
 with store() as c:
  c.execute('PRAGMA journal_mode=WAL')
  c.executescript("""
 CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,mp_id TEXT,feed TEXT,start TEXT,end TEXT,status TEXT,phase TEXT,message TEXT,page INTEGER DEFAULT 1,scanned INTEGER DEFAULT 0,created TEXT,updated TEXT,zip TEXT);
 CREATE TABLE IF NOT EXISTS items(task_id TEXT,id TEXT,title TEXT,published INTEGER,status TEXT DEFAULT 'pending',error TEXT,PRIMARY KEY(task_id,id));
 CREATE TABLE IF NOT EXISTS articles(id TEXT PRIMARY KEY,mp_id TEXT,title TEXT,published INTEGER,url TEXT,text TEXT,html TEXT,saved TEXT,kind TEXT);
 CREATE INDEX IF NOT EXISTS task_items_status ON items(task_id,status);
 """)
  if 'cover' not in {r[1] for r in c.execute('PRAGMA table_info(items)')}:c.execute("ALTER TABLE items ADD COLUMN cover TEXT DEFAULT ''")
  c.execute("UPDATE tasks SET status='queued',message='服务重启，继续未完成任务',updated=? WHERE status='running'",(now(),))
def metadata():
 c=sqlite3.connect('file:'+str(META)+'?mode=ro',uri=True,timeout=15);c.row_factory=sqlite3.Row;return c
def feeds():
 with contextlib.closing(metadata()) as c:return [dict(r) for r in c.execute('SELECT id,mp_name AS name FROM feeds ORDER BY mp_name')]
def task(tid):
 with store() as c:
  r=c.execute('SELECT * FROM tasks WHERE id=?',(tid,)).fetchone()
  if not r:raise KeyError('任务不存在')
  d=dict(r);counts=dict(c.execute('SELECT status,count(*) FROM items WHERE task_id=? GROUP BY status',(tid,)).fetchall())
  d.update(excluded=counts.get('excluded',0),total=sum(counts.values())-counts.get('excluded',0),saved=counts.get('saved',0),failed=counts.get('failed',0),pending=counts.get('pending',0))
  d['downloadable']=bool(d.pop('zip',None))
  d['can_download']=d['saved']>0 and d['status'] in ('paused','cancelled','completed','completed_with_errors')
  return d
def update(tid,**kw):
 kw['updated']=now()
 with store() as c:c.execute('UPDATE tasks SET '+','.join(k+'=?' for k in kw)+' WHERE id=?',(*kw.values(),tid))
def active(tid):
 if task(tid)['status']=='cancelled':raise Pause('任务已停止，已保存内容保留')
def create(mp_id,start,end):
 validate_dates(start,end)
 if shutil.disk_usage(ROOT).free<512*1024*1024:raise ValueError('存储空间不足，暂时无法创建新任务')
 fs={x['id']:x['name'] for x in feeds()}
 if mp_id not in fs:raise ValueError('请选择已订阅的公众号')
 with store() as c:
  r=c.execute("SELECT id FROM tasks WHERE mp_id=? AND start=? AND end=? AND status IN ('queued','running','paused')",(mp_id,start,end)).fetchone()
  if r:return task(r['id'])
  if c.execute("SELECT count(*) FROM tasks WHERE status IN ('queued','running')").fetchone()[0]>=20:raise ValueError('待处理任务较多，请稍后再创建')
  tid=uuid.uuid4().hex
  c.execute('INSERT INTO tasks(id,mp_id,feed,start,end,status,phase,message,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?)',(tid,mp_id,fs[mp_id],start,end,'queued','list','等待开始',now(),now()))
 WAKE.set();return task(tid)
def account():
 with contextlib.closing(metadata()) as c:r=c.execute('SELECT id,token FROM accounts WHERE status=1 ORDER BY id LIMIT 1').fetchone()
 if not r:raise Pause('请先在账号管理中登录微信读书，再继续任务')
 return dict(r)
def check_collection_pause():
 if PAUSE_FILE.exists():raise Pause('微信读书采集已暂停，已保留进度')

def request(path,acct):
 check_collection_pause()
 if shutil.disk_usage(ROOT).free<256*1024*1024:raise Pause('存储空间不足，已暂停并保留进度')
 # All upstream calls remain serialized and rate limited; 401/422/429 stop this task.
 time.sleep(GAP)
 req=urllib.request.Request(RELAY+'/api/v2/platform/mps/'+path,headers={'xid':acct['id'],'Authorization':'Bearer '+acct['token'],'X-WeWe-Read-Mode':'strict'})
 try:
  with urllib.request.urlopen(req,timeout=100) as r:
   body=r.read(12*1024*1024+1)
   if len(body)>12*1024*1024:raise ValueError('文章响应过大')
   return json.loads(body)
 except urllib.error.HTTPError as e:
  if e.code in (401,403,409,422,429):
   raise Pause({409:'中转正在处理另一项读取，已保留当前进度',401:'登录已失效，请重新登录后继续',403:'当前账号无法访问，请检查账号后继续',422:'平台要求验证或该公众号暂不可读，请在微信读书确认后继续',429:'平台限流，任务已暂停，请稍后再继续'}[e.code])
  if e.code==400:
   try:code=json.loads(e.read(4096)).get('code')
   except (ValueError,AttributeError):code=None
   if code in ('ARTICLE_BODY_MISSING','UPSTREAM_BODY_EMPTY','UPSTREAM_CONTENT_SHAPE'):
    raise Pause('中转未返回可验证正文，已保留进度')
  raise ValueError('正文接口暂不可用（HTTP '+str(e.code)+'）')
 except (urllib.error.URLError,TimeoutError):raise Pause('连接超时，已保留进度，可稍后继续')
def article_ref(mp_id,article_id):
 value=article_id
 if value.startswith('MP_WXS_'):
  if not value.startswith(mp_id+'_'):raise ValueError('文章与公众号不匹配')
  value=value[len(mp_id)+1:]
 if re.fullmatch(r'WR[A-Za-z0-9_~-]{23,1024}',value):return 'weread',value
 if re.fullmatch(r'[A-Za-z0-9_-]{10,128}',value):return 'wechat',value
 raise ValueError('文章标识无效')

class OfficialRedirect(urllib.request.HTTPRedirectHandler):
 def redirect_request(self,req,fp,code,msg,headers,newurl):
  u=urllib.parse.urlsplit(newurl)
  if u.scheme!='https' or u.hostname!='mp.weixin.qq.com' or u.port not in (None,443) or u.username or u.password:raise ValueError('文章跳转地址不受支持')
  return super().redirect_request(req,fp,code,msg,headers,newurl)

def stored_original_url(mp_id,article_id,title,published):
 with contextlib.closing(metadata()) as c:
  if not c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='article_original_links'").fetchone():return None
  row=c.execute("SELECT url,source FROM article_original_links WHERE article_id=? AND mp_id=? AND title=? AND publish_time=? AND url IS NOT NULL",(article_id,mp_id,title,published)).fetchone()
 if not row:return None
 url=row['url']
 try:
  parts=urllib.parse.urlsplit(url)
  if not url.startswith('https://mp.weixin.qq.com/') or parts.netloc!='mp.weixin.qq.com':return None
  token=re.fullmatch(r'/s/([A-Za-z0-9_-]{22})',parts.path)
  if token:
   _,ref=article_ref(mp_id,article_id)
   return url if token[1]==ref or row['source'] in ('weread','verified-archive') else None
  query=urllib.parse.parse_qs(parts.query)
  if parts.path!='/s' or not all(len(query.get(k,[]))==1 for k in ('__biz','mid','idx','sn')):return None
  biz=query['__biz'][0]
  account=base64.b64decode(biz+'='*(-len(biz)%4),validate=True).decode('ascii')
  return url if account.isdigit() and mp_id=='MP_WXS_'+account else None
 except (ValueError,UnicodeError):return None

def article_content(mp_id,article_id,acct,title=None,published=None):
 check_collection_pause()
 kind,ref=article_ref(mp_id,article_id)
 # A cached link is presentation data. WR reading still follows the coordinated relay.
 if kind=='weread':
  result=request(urllib.parse.quote(mp_id,safe='')+'/article-content?id='+urllib.parse.quote(ref,safe=''),acct)
  cached=stored_original_url(mp_id,article_id,title,published) if title is not None else None
  if cached and isinstance(result,dict):result={**result,'url':cached}
  return result
 if shutil.disk_usage(ROOT).free<256*1024*1024:raise Pause('存储空间不足，已暂停并保留进度')
 time.sleep(GAP)
 url='https://mp.weixin.qq.com/s/'+ref
 req=urllib.request.Request(url,headers={'User-Agent':'Mozilla/5.0'})
 try:
  with urllib.request.build_opener(OfficialRedirect()).open(req,timeout=45) as r:
   raw=r.read(12*1024*1024+1)
   if len(raw)>12*1024*1024:raise ValueError('文章响应过大')
   body=raw.decode('utf-8',errors='replace')
   if 'id="js_content"' not in body and "id='js_content'" not in body and any(x in body for x in ('环境异常','访问过于频繁','完成验证','sec_check')):raise Pause('微信文章需要人工验证，已保留进度，请确认文章可读后继续')
   return {'html':body,'url':r.geturl()}
 except urllib.error.HTTPError as e:
  if e.code in (403,429):raise Pause('微信文章暂时限制访问，已保留进度，请稍后继续')
  raise ValueError('微信原文暂不可用（HTTP '+str(e.code)+'）')
 except (urllib.error.URLError,TimeoutError):raise Pause('连接微信原文超时，已保留进度，可稍后继续')

def deduplicate(t):
 # Same feed, exact title, second-level timestamp AND non-empty cover; never title alone.
 with store() as c:
  groups=c.execute("SELECT title,published,cover FROM items WHERE task_id=? AND cover<>'' GROUP BY title,published,cover HAVING count(*)>1",(t['id'],)).fetchall()
  for g in groups:
   rows=c.execute('SELECT * FROM items WHERE task_id=? AND title=? AND published=? AND cover=?',(t['id'],*g)).fetchall()
   refs={}
   try:
    for r in rows:refs.setdefault(article_ref(t['mp_id'],r['id']),[]).append(r)
   except ValueError:continue
   kinds=[k[0] for k in refs]
   # Multiple distinct articles of either type remain separate, even with identical metadata.
   if kinds.count('weread')>1 or kinds.count('wechat')>1:continue
   keep=max(rows,key=lambda r:(r['status']=='saved',article_ref(t['mp_id'],r['id'])[0]=='weread'))
   for r in rows:
    if r['id']!=keep['id']:c.execute('DELETE FROM items WHERE task_id=? AND id=?',(t['id'],r['id']))

class Body(HTMLParser):
 ALLOWED={'p','div','section','span','h1','h2','h3','h4','h5','h6','strong','b','em','i','u','s','blockquote','ul','ol','li','br','hr','table','thead','tbody','tr','th','td','img','a','pre','code','figure','figcaption'}
 VOID={'br','hr','img','meta','input','link','source','wbr'}
 BLOCK={'p','div','section','h1','h2','h3','h4','h5','h6','li','br','tr','blockquote'}
 def __init__(self):super().__init__(convert_charrefs=True);self.depth=0;self.skip=0;self.parts=[];self.words=[];self.images=[]
 def handle_starttag(self,tag,attrs):
  a=dict(attrs)
  if not self.depth:
   if a.get('id')=='js_content' or 'rich_media_content' in a.get('class','').split():self.depth=1
   return
  if tag not in self.VOID:self.depth+=1
  if tag in {'script','style','iframe','object','form'}:self.skip+=1
  if self.skip:return
  if tag not in self.ALLOWED:return
  attr=''
  if tag=='img':
   src=a.get('data-src') or a.get('src','')
   if not src.startswith('https://'):return
   self.images.append(src);attr=' src="'+html.escape(src,quote=True)+'"'
  if tag=='a':
   href=a.get('href','')
   if href.startswith('https://'):attr=' href="'+html.escape(href,quote=True)+'" rel="noopener noreferrer"'
  self.parts.append('<'+tag+attr+'>')
  if tag in self.BLOCK:self.words.append('\n')
 def handle_startendtag(self,tag,attrs):self.handle_starttag(tag,attrs)
 def handle_endtag(self,tag):
  if not self.depth:return
  if self.skip:
   if tag in {'script','style','iframe','object','form'}:self.skip-=1
  elif tag in self.ALLOWED:
   self.parts.append('</'+tag+'>')
   if tag in self.BLOCK:self.words.append('\n')
  if tag not in self.VOID:self.depth-=1
 def handle_data(self,data):
  if self.depth and not self.skip:self.parts.append(html.escape(data));self.words.append(data)
def extract(raw):
 b=Body();b.feed(raw)
 text='\n\n'.join(x.strip() for x in ''.join(b.words).replace('\xa0',' ').splitlines() if x.strip())
 if not text and not b.images:
  # WeRead sometimes embeds plain content in a JS literal. Decode only escapes; never evaluate.
  m=re.search(r"content_noencode:\s*'((?:\\.|[^'\\])*)'",raw)
  if m:
   def esc(m):
    x=m[1]
    return chr(int(x[1:],16)) if x[:1] in ('u','x') else {'n':'\n','r':'\r','t':'\t'}.get(x,x)
   text=re.sub(r'\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|n|r|t|.|$)',esc,m[1]).strip()
   b.parts=['<p>'+html.escape(text)+'</p>']
 if len(text)<30 and not b.images:raise ValueError('未识别到完整正文，未计为成功')
 if not text:text='这是一篇图片文章，图片见下方引用。'
 if b.images:text+='\n\n'+'\n\n'.join('![]('+u+')' for u in b.images)
 return text,''.join(b.parts),'image' if b.images and len(''.join(b.words).strip())<30 else 'text'
def ingest(t,rows):
 start=int(dt.datetime.combine(dt.date.fromisoformat(t['start']),dt.time.min,TZ).timestamp())
 end=int(dt.datetime.combine(dt.date.fromisoformat(t['end'])+dt.timedelta(days=1),dt.time.min,TZ).timestamp())
 with store() as c:
  for a in rows:
   stamp=a.get('publishTime',0)
   if isinstance(stamp,(int,float)) and start<=stamp<end and isinstance(a.get('id'),str):
    c.execute("INSERT INTO items(task_id,id,title,published,cover) VALUES(?,?,?,?,?) ON CONFLICT(task_id,id) DO UPDATE SET cover=CASE WHEN excluded.cover<>'' THEN excluded.cover ELSE items.cover END",(t['id'],a['id'],str(a.get('title') or '无标题'),int(stamp),str(a.get('picUrl') or '')))
def scan(t,acct):
 with contextlib.closing(metadata()) as c:
  existing=[dict(r) for r in c.execute('SELECT id,title,publish_time AS publishTime,pic_url AS picUrl FROM articles WHERE mp_id=?',(t['mp_id'],))]
 ingest(t,existing)
 old_pages=0;last=None;page=t['page'];unknown=0
 cutoff=int(dt.datetime.combine(dt.date.fromisoformat(t['start']),dt.time.min,TZ).timestamp())
 while page<=1000:
  active(t['id']);update(t['id'],message='正在获取文章清单 · 第'+str(page)+'页',page=page)
  rows=request(urllib.parse.quote(t['mp_id'],safe='')+'/articles?page='+str(page),acct)
  if not isinstance(rows,list):raise Pause('列表接口返回异常，稍后可继续')
  if not rows:break
  fp=hashlib.sha256(json.dumps(rows,sort_keys=True).encode()).hexdigest()
  if fp==last:raise Pause('平台重复返回同一页，已暂停以避免遗漏，请稍后继续')
  last=fp;ingest(t,rows)
  dates=[a.get('publishTime',0) for a in rows];valid=[d for d in dates if isinstance(d,(int,float)) and d>0]
  unknown+=len(rows)-len(valid)
  old_pages=old_pages+1 if valid and len(valid)==len(rows) and max(valid)<cutoff else 0
  update(t['id'],page=page+1,scanned=t['scanned']+len(rows));t['scanned']+=len(rows);page+=1
  if old_pages>=2:break
 else:raise Pause('本次扫描量较大，已保存进度，可稍后继续')
 deduplicate(t)
 update(t['id'],phase='body',message='正在保存正文'+('；部分日期未确认，详见任务说明' if unknown else ''))
def bundle(tid):
 # Serialize atomic ZIP replacement when several download requests arrive together.
 with BUNDLE_LOCK:return _bundle(tid)

def _bundle(tid):
 if shutil.disk_usage(ROOT).free<256*1024*1024:raise Pause('存储空间不足，暂时无法打包，正文已保留')
 t=task(tid)
 with store() as c:
  rows=[dict(r) for r in c.execute("SELECT i.*,a.url,a.kind FROM items i LEFT JOIN articles a ON i.id=a.id WHERE task_id=? AND i.status<>'excluded' ORDER BY i.published DESC,i.id",(tid,))]
 # Count the same item snapshot being exported, including an in-flight article saved after stop.
 t['saved']=sum(r['status']=='saved' for r in rows);t['failed']=sum(r['status']=='failed' for r in rows);t['pending']=sum(r['status']=='pending' for r in rows);t['total']=len(rows)
 folder=ROOT/'packages';folder.mkdir(exist_ok=True);temp=folder/(tid+'.tmp');dest=folder/(tid+'.zip')
 def safe(s):return re.sub(r'[<>:"/\\|?*\x00-\x1f]','_',s).strip('. ')[:70] or '文章'
 lines=['# '+t['feed']+' · 文章合集','','日期：'+t['start']+' 至 '+t['end'],'','图片保留原图引用，未批量下载图片。仅包含本次账号可访问且已成功保存的正文。','']
 failed=[];manifest=[]
 with zipfile.ZipFile(temp,'w',zipfile.ZIP_DEFLATED) as z:
  for i,r in enumerate(rows,1):
   entry={k:r[k] for k in ('id','title','published','status','error','url','kind')};manifest.append(entry)
   if r['status']!='saved':failed.append(entry);continue
   with store() as c:r.update(dict(c.execute('SELECT text,html FROM articles WHERE id=?',(r['id'],)).fetchone()))
   name='文章/'+str(i).zfill(4)+'-'+safe(r['title'])+'-'+hashlib.sha256(r['id'].encode()).hexdigest()[:8]
   stamp=dt.datetime.fromtimestamp(r['published'],TZ).strftime('%Y-%m-%d %H:%M')
   md='# '+r['title']+'\n\n公众号：'+t['feed']+'\n\n发布时间：'+stamp+'\n\n原文：'+(r['url'] or '链接未返回')+'\n\n---\n\n'+r['text']+'\n'
   z.writestr(name+'.md',md)
   z.writestr(name+'.html','<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+html.escape(r['title'])+'</title><style>body{max-width:800px;margin:32px auto;padding:0 20px;font:16px/1.8 system-ui,sans-serif}img{max-width:100%}pre{white-space:pre-wrap}</style><h1>'+html.escape(r['title'])+'</h1>'+r['html']+'</html>')
   lines.append(str(i)+'. ['+r['title'].replace('[','').replace(']','')+']('+urllib.parse.quote(name+'.md')+') · '+stamp+' · [原文]('+r['url']+')')
  lines+=['','已保存 '+str(t['saved'])+' / '+str(t['total'])+' 篇；未成功 '+str(t['failed'])+' 篇；尚未获取 '+str(t['pending'])+' 篇。','清单范围受平台接口、账号权限和文章可用性影响，不包含已删除、无权限或无法核实日期的内容。']
  z.writestr('目录.md','\n'.join(lines))
  z.writestr('清单.json',json.dumps({'task':t,'articles':manifest},ensure_ascii=False,indent=2))
  if failed:
   f=io.StringIO();w=csv.writer(f);w.writerow(['文章','错误'])
   for r in failed:w.writerow([r['title'],r['error'] or ('尚未获取（任务未完成或已停止）' if r['status']=='pending' else '未能保存正文')])
   z.writestr('未成功文章.csv','\ufeff'+f.getvalue())
 os.replace(temp,dest);update(tid,zip=str(dest))
def work(t):
 check_collection_pause()
 acct=account()
 if t['phase']=='list':scan(t,acct)
 with store() as c:rows=[dict(r) for r in c.execute("SELECT * FROM items WHERE task_id=? AND status='pending' ORDER BY published DESC",(t['id'],))]
 failures=0
 for a in rows:
  active(t['id']);stats=task(t['id']);update(t['id'],message='正在保存正文 '+str(stats['saved']+stats['failed']+1)+' / '+str(stats['total']))
  try:
   with store() as c:cached=c.execute('SELECT id FROM articles WHERE id=?',(a['id'],)).fetchone()
   if not cached:
    j=article_content(t['mp_id'],a['id'],acct,a['title'],a['published'])
    if not isinstance(j,dict) or not isinstance(j.get('html'),str):raise ValueError('正文接口未返回文章内容')
    text,body,kind=extract(j['html']);url=str(j.get('url') or '')
    if not url.startswith(('https://mp.weixin.qq.com/','https://weread.qq.com/')):url=''
    with store() as c:c.execute('INSERT OR IGNORE INTO articles VALUES(?,?,?,?,?,?,?,?,?)',(a['id'],t['mp_id'],a['title'],a['published'],url,text,body,now(),kind))
   with store() as c:c.execute("UPDATE items SET status='saved',error=NULL WHERE task_id=? AND id=?",(t['id'],a['id']))
   failures=0
  except Pause:raise
  except Exception as e:
   with store() as c:c.execute("UPDATE items SET status='failed',error=? WHERE task_id=? AND id=?",(str(e)[:250],t['id'],a['id']))
   failures+=1
   if failures>=5:raise Pause('连续5篇未能保存，已暂停并保留进度。最近原因：'+str(e)[:120])
 active(t['id']);bundle(t['id']);stats=task(t['id']);active(t['id'])
 update(t['id'],status='completed_with_errors' if stats['failed'] else 'completed',phase='done',message='已保存 '+str(stats['saved'])+' 篇'+('，部分文章未成功，详见下载清单' if stats['failed'] else ''))
def worker():
 while True:
  with store() as c:r=c.execute("SELECT * FROM tasks WHERE status='queued' ORDER BY created LIMIT 1").fetchone()
  if not r:WAKE.wait(3);WAKE.clear();continue
  t=dict(r)
  with store() as c:claimed=c.execute("UPDATE tasks SET status='running',updated=? WHERE id=? AND status='queued'",(now(),t['id'])).rowcount
  if not claimed:continue
  try:work(t)
  except Pause as e:
   if task(t['id'])['status']!='cancelled':update(t['id'],status='paused',message=str(e))
  except Exception:update(t['id'],status='paused',message='暂时无法完成，进度已保存，请稍后继续')
def supervise():
 while True:
  try:worker()
  except Exception:
   time.sleep(5)
   try:init()
   except Exception:time.sleep(5)

def act(tid,action):
 t=task(tid)
 if action=='cancel':
  if t['status'] in ('queued','running','paused'):update(tid,status='cancelled',message='已停止，已保存内容保留')
 elif action=='resume':
  if t['status'] not in ('paused','cancelled','completed_with_errors'):raise ValueError('任务当前无需继续')
  with store() as c:c.execute("UPDATE items SET status='pending',error=NULL WHERE task_id=? AND status='failed'",(tid,))
  update(tid,status='queued',message='等待继续',zip=None);WAKE.set()
 else:raise ValueError('不支持的操作')
 return task(tid)
class Handler(BaseHTTPRequestHandler):
 def log_message(self,*args):pass
 def send(self,status,payload):
  data=json.dumps(payload,ensure_ascii=False).encode();self.send_response(status);self.send_header('Content-Type','application/json; charset=utf-8');self.send_header('Content-Length',str(len(data)));self.send_header('Cache-Control','no-store');self.end_headers();self.wfile.write(data)
 def authorized(self):
  value=self.headers.get('Authorization','')
  return bool(AUTH) and hmac.compare_digest(value,AUTH)
 def do_GET(self):
  path=urllib.parse.urlsplit(self.path).path
  if path=='/health':return self.send(200,{'ok':True})
  if not self.authorized():return self.send(401,{'error':'管理授权已失效，请重新登录'})
  try:
   if path=='/api/article-tasks/feeds':return self.send(200,feeds())
   if path=='/api/article-tasks':
    with store() as c:ids=[r[0] for r in c.execute('SELECT id FROM tasks ORDER BY created DESC LIMIT 100')]
    return self.send(200,[task(tid) for tid in ids])
   m=re.fullmatch(r'/api/article-tasks/([a-f0-9]{32})/download',path)
   if m:
    t=task(m[1])
    if not t['can_download']:return self.send(409,{'error':'停止或暂停后，有已保存正文即可下载'})
    p=ROOT/'packages'/(m[1]+'.zip')
    # Stopped/paused tasks are exported on demand; no acquisition is started here.
    if t['status'] in ('cancelled','paused') or not p.is_file():bundle(m[1])
    if not p.is_file():return self.send(404,{'error':'压缩包不存在，请继续任务重新生成'})
    self.send_response(200);self.send_header('Content-Type','application/zip');self.send_header('Content-Length',str(p.stat().st_size));self.send_header('Content-Disposition',"attachment; filename=articles.zip; filename*=UTF-8''"+urllib.parse.quote(t['feed']+'-'+t['start']+'-'+t['end']+'.zip'));self.send_header('Cache-Control','no-store');self.end_headers()
    with p.open('rb') as f:
     while data:=f.read(1024*1024):self.wfile.write(data)
    return
   return self.send(404,{'error':'页面不存在'})
  except KeyError:return self.send(404,{'error':'任务不存在'})
  except Exception:return self.send(503,{'error':'暂时无法读取任务，请稍后刷新'})
 def do_POST(self):
  if not self.authorized():return self.send(401,{'error':'管理授权已失效，请重新登录'})
  try:
   length=int(self.headers.get('Content-Length','0'))
   if not 0<length<8192:raise ValueError('请求内容不合法')
   body=json.loads(self.rfile.read(length))
   path=urllib.parse.urlsplit(self.path).path
   if path=='/api/article-tasks':return self.send(201,create(body.get('mpId'),body.get('start'),body.get('end')))
   m=re.fullmatch(r'/api/article-tasks/([a-f0-9]{32})/(resume|cancel)',path)
   if m:return self.send(200,act(m[1],m[2]))
   return self.send(404,{'error':'操作不存在'})
  except (ValueError,TypeError):return self.send(400,{'error':str(__import__('sys').exc_info()[1])[:200]})
  except KeyError:return self.send(404,{'error':'任务不存在'})
  except Exception:return self.send(503,{'error':'暂时无法创建任务，请确认服务正常'})
if __name__=='__main__':
 if not AUTH:raise SystemExit('AUTH_CODE must be configured')
 init();threading.Thread(target=supervise,daemon=True).start()
 ThreadingHTTPServer(('0.0.0.0',int(os.environ.get('PORT','8091'))),Handler).serve_forever()
