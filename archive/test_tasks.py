import contextlib,datetime as dt,hashlib,http.client,importlib.util,io,json,os,sqlite3,tempfile,threading,unittest,urllib.request,zipfile
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('archive',Path(__file__).with_name('task_service.py'));m=importlib.util.module_from_spec(spec);import_root=tempfile.TemporaryDirectory()
with patch.dict(os.environ,{'TASK_DATA':import_root.name}):spec.loader.exec_module(m)
import_root.cleanup()
class Tasks(unittest.TestCase):
 def setUp(self):
  self.temp=tempfile.TemporaryDirectory();m.ROOT=Path(self.temp.name);m.DB=m.ROOT/'tasks.sqlite3';m.META=m.ROOT/'metadata.db';m.AUTH='unit-secret'
  c=sqlite3.connect(m.META);c.executescript("CREATE TABLE feeds(id TEXT,mp_name TEXT);INSERT INTO feeds VALUES('MP_WXS_1','测试号');CREATE TABLE accounts(id TEXT,token TEXT,status INTEGER,updated_at TEXT);INSERT INTO accounts VALUES('a','not-real',1,'2026');CREATE TABLE articles(id TEXT,mp_id TEXT,title TEXT,publish_time INTEGER,pic_url TEXT);");c.close();m.init()
 def tearDown(self):self.temp.cleanup()
 def test_calendar_limit(self):
  m.validate_dates('2024-02-29','2025-02-28')
  for a,b in [('2024-02-28','2025-03-01'),('2026-02-01','2026-01-01'),('bad','2025-01-01'),('2027-01-01','2027-01-02')]:
   with self.assertRaises(ValueError):m.validate_dates(a,b)
 def test_feed_guard_and_duplicate(self):
  with self.assertRaises(ValueError):m.create('../../escape','2026-01-01','2026-01-02')
  a=m.create('MP_WXS_1','2026-01-01','2026-01-02');b=m.create('MP_WXS_1','2026-01-01','2026-01-02');self.assertEqual(a['id'],b['id'])
 def test_sanitize_and_image_note(self):
  text,body,kind=m.extract('<div id="js_content"><p>'+('正文测试'*10)+'</p><script>evil()</script><img data-src="https://example.com/a.jpg" onerror="evil()"><a href="javascript:evil()">链接</a></div>')
  self.assertNotIn('<script',body);self.assertNotIn('onerror',body);self.assertNotIn('javascript:',body);self.assertNotIn('evil()',body);self.assertIn('正文测试',text)
  with self.assertRaises(ValueError):m.extract('<html>请验证</html>')
  self.assertEqual(m.extract('<div id="js_content"><img src="https://example.com/a.jpg"></div>')[2],'image')
 def test_date_filter_and_end_day(self):
  t=m.create('MP_WXS_1','2026-01-01','2026-01-02')
  stamp=lambda s:int(dt.datetime.fromisoformat(s).replace(tzinfo=m.TZ).timestamp())
  m.ingest(t,[{'id':str(i),'title':'标题','publishTime':stamp(s)} for i,s in enumerate(['2025-12-31T23:59:59','2026-01-01T00:00:00','2026-01-02T23:59:59','2026-01-03T00:00:00'])])
  self.assertEqual(m.task(t['id'])['total'],2)
 def test_work_persistence_zip_and_cache(self):
  t=m.create('MP_WXS_1','2026-01-01','2026-01-02');stamp=int(dt.datetime(2026,1,1,tzinfo=m.TZ).timestamp())
  calls=[]
  def req(path,account):
   calls.append(path)
   if 'articles?page=1' in path:return [{'id':'WR'+'a'*30,'title':'标题/安全','publishTime':stamp}]
   if 'articles?page=' in path:return []
   return {'html':'<div id="js_content"><p>'+('可保存的正文。'*15)+'</p></div>','url':'https://mp.weixin.qq.com/s/valid'}
  with patch.object(m,'request',side_effect=req):m.work(t)
  done=m.task(t['id']);self.assertEqual(done['status'],'completed');self.assertEqual(done['saved'],1)
  with zipfile.ZipFile(m.ROOT/'packages'/(t['id']+'.zip')) as z:
   self.assertIsNone(z.testzip());self.assertIn('目录.md',z.namelist());self.assertTrue(any(x.endswith('.md') and x.startswith('文章/') for x in z.namelist()))
  with m.store() as c:self.assertGreater(len(c.execute('SELECT text FROM articles').fetchone()[0]),30)
  # Simulate interrupted work and restart: durable items and articles are retained.
  m.update(t['id'],status='running');m.init();self.assertEqual(m.task(t['id'])['status'],'queued');self.assertEqual(m.task(t['id'])['saved'],1)
 def test_reference_routing_and_redirect_guard(self):
  wr='WR'+'x'*30
  with patch.object(m,'request',return_value={'html':'body'}) as req:
   m.article_content('MP_WXS_1','MP_WXS_1_'+wr,{'id':'a','token':'private'})
   self.assertIn('id='+wr,req.call_args.args[0])
  for bad in ('MP_WXS_2_'+wr,'https://evil.test/','../escape'):
   with self.assertRaises(ValueError):m.article_ref('MP_WXS_1',bad)
  class Response:
   def __enter__(self):return self
   def __exit__(self,*args):pass
   def read(self,n):return b'<div id="js_content">public body</div>'
   def geturl(self):return 'https://mp.weixin.qq.com/s/abcdefghijklmno'
  with patch.object(m.time,'sleep'),patch.object(m.urllib.request,'build_opener') as opener,patch.object(m,'request') as relay:
   opener.return_value.open.return_value=Response()
   result=m.article_content('MP_WXS_1','abcdefghijklmno',{'id':'private','token':'private'})
   relay.assert_not_called();self.assertEqual(result['url'],Response().geturl())
   sent=opener.return_value.open.call_args.args[0]
   self.assertFalse(sent.has_header('Authorization'));self.assertFalse(sent.has_header('Xid'))
  for url in ('http://mp.weixin.qq.com/s/a','https://evil.test/','https://mp.weixin.qq.com:8443/s/a','https://u:p@mp.weixin.qq.com/s/a'):
   with self.assertRaises(ValueError):m.OfficialRedirect().redirect_request(None,None,302,'',{},url)
 def test_deduplicate_aliases_only_with_full_identity(self):
  t=m.create('MP_WXS_1','2026-01-01','2026-01-02');stamp=int(dt.datetime(2026,1,1,tzinfo=m.TZ).timestamp())
  wr='WR'+'a'*30
  m.ingest(t,[{'id':'abcdefghijklmno','title':'同标题','publishTime':stamp,'picUrl':'cover'}, {'id':wr,'title':'同标题','publishTime':stamp,'picUrl':'cover'}, {'id':'otherabcdefghij','title':'同标题','publishTime':stamp,'picUrl':'other-cover'}])
  with m.store() as c:c.execute("UPDATE items SET status='saved' WHERE id=?",(wr,))
  m.deduplicate(t);self.assertEqual(m.task(t['id'])['total'],2);self.assertEqual(m.task(t['id'])['saved'],1)
  # Repeated metadata imports must not erase a saved result, and missing covers never collapse.
  m.ingest(t,[{'id':wr,'title':'同标题','publishTime':stamp}]);self.assertEqual(m.task(t['id'])['saved'],1)
  m.ingest(t,[{'id':'missingcover123','title':'同标题','publishTime':stamp}]);m.deduplicate(t);self.assertEqual(m.task(t['id'])['total'],3)
 def test_pause_resume_no_fake_completion(self):
  t=m.create('MP_WXS_1','2026-01-01','2026-01-02')
  with patch.object(m,'request',side_effect=m.Pause('平台限流')):
   with self.assertRaises(m.Pause):m.work(t)
  m.update(t['id'],status='paused');m.act(t['id'],'resume');self.assertEqual(m.task(t['id'])['status'],'queued')
 def test_auth_and_download_traversal(self):
  server=m.ThreadingHTTPServer(('127.0.0.1',0),m.Handler);thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
  try:
   c=http.client.HTTPConnection('127.0.0.1',server.server_port)
   c.request('GET','/api/article-tasks');r=c.getresponse();self.assertEqual(r.status,401);r.read()
   c.request('GET','/api/article-tasks',headers={'Authorization':'unit-secret'});r=c.getresponse();self.assertEqual(r.status,200);r.read()
   c.request('GET','/api/article-tasks/../../metadata.db/download',headers={'Authorization':'unit-secret'});r=c.getresponse();self.assertEqual(r.status,404);r.read()
   t=m.create('MP_WXS_1','2026-01-01','2026-01-02')
   stamp=int(dt.datetime(2026,1,1,tzinfo=m.TZ).timestamp())
   m.ingest(t,[{'id':'http-download','title':'下载测试','publishTime':stamp}])
   with m.store() as db:
    db.execute('INSERT INTO articles VALUES(?,?,?,?,?,?,?,?,?)',('http-download','MP_WXS_1','下载测试',stamp,'https://mp.weixin.qq.com/s/unit','内容'*40,'<p>正文</p>',m.now(),'text'))
    db.execute("UPDATE items SET status='saved' WHERE task_id=?",(t['id'],))
   m.bundle(t['id']);m.update(t['id'],status='completed')
   c.request('GET','/api/article-tasks/'+t['id']+'/download');r=c.getresponse();self.assertEqual(r.status,401);r.read()
   c.request('GET','/api/article-tasks/'+t['id']+'/download',headers={'Authorization':'unit-secret'});r=c.getresponse();self.assertEqual(r.status,200)
   with zipfile.ZipFile(io.BytesIO(r.read())) as z:self.assertIn('目录.md',z.namelist());self.assertIsNone(z.testzip())
   c.close()
  finally:server.shutdown();server.server_close()
 def test_cancelled_export_only_saved_without_acquiring(self):
  t=m.create('MP_WXS_1','2026-01-01','2026-01-02');stamp=int(dt.datetime(2026,1,1,tzinfo=m.TZ).timestamp())
  m.ingest(t,[{'id':name,'title':name,'publishTime':stamp} for name in ('saved-article','pending-article','failed-article','excluded-article')])
  with m.store() as db:
   db.execute('INSERT INTO articles VALUES(?,?,?,?,?,?,?,?,?)',('saved-article','MP_WXS_1','saved-article',stamp,'https://mp.weixin.qq.com/s/unit','正文'*40,'<p>正文</p>',m.now(),'text'))
   db.execute("UPDATE items SET status='saved' WHERE task_id=? AND id='saved-article'",(t['id'],))
   db.execute("UPDATE items SET status='failed',error='原文不可读' WHERE task_id=? AND id='failed-article'",(t['id'],))
   db.execute("UPDATE items SET status='excluded' WHERE task_id=? AND id='excluded-article'",(t['id'],))
  self.assertEqual(m.task(t['id'])['excluded'],1);self.assertEqual(m.task(t['id'])['total'],3)
  m.act(t['id'],'cancel');self.assertTrue(m.task(t['id'])['can_download']);self.assertFalse(m.task(t['id'])['downloadable'])
  server=m.ThreadingHTTPServer(('127.0.0.1',0),m.Handler);threading.Thread(target=server.serve_forever,daemon=True).start()
  try:
   c=http.client.HTTPConnection('127.0.0.1',server.server_port)
   with patch.object(m,'request') as upstream,patch.object(m,'article_content') as content:
    c.request('GET','/api/article-tasks/'+t['id']+'/download',headers={'Authorization':'unit-secret'});r=c.getresponse();self.assertEqual(r.status,200)
    with zipfile.ZipFile(io.BytesIO(r.read())) as z:
     self.assertIsNone(z.testzip());self.assertEqual(len([n for n in z.namelist() if n.startswith('文章/') and n.endswith('.md')]),1)
     self.assertEqual(len(json.loads(z.read('清单.json'))['articles']),3);self.assertIn('尚未获取 1 篇',z.read('目录.md').decode());self.assertIn('尚未获取',z.read('未成功文章.csv').decode('utf-8-sig'))
    upstream.assert_not_called();content.assert_not_called()
   self.assertEqual(m.task(t['id'])['status'],'cancelled');self.assertEqual(m.task(t['id'])['saved'],1);self.assertEqual(m.task(t['id'])['pending'],1)
   # Paused tasks have the same export path; running tasks cannot start a snapshot download.
   m.update(t['id'],status='paused');self.assertTrue(m.task(t['id'])['can_download'])
   m.update(t['id'],status='running');c.request('GET','/api/article-tasks/'+t['id']+'/download',headers={'Authorization':'unit-secret'});r=c.getresponse();self.assertEqual(r.status,409);r.read();c.close()
  finally:server.shutdown();server.server_close()
if __name__=='__main__':unittest.main()
