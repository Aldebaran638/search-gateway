"""Loopback-only personal search gateway. Python 3.10+."""
import extract
import hashlib, hmac, json, os, secrets, sqlite3, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, HTTPRedirectHandler, build_opener
from urllib.error import HTTPError
from urllib.parse import urlencode

ROOT = Path.home()/'.config/search-gateway'
CONFIG = ROOT/'config.json'
LOCK = threading.RLock()
SYNC = threading.Lock()
STATE = {}
URL = {'brave':'https://api.search.brave.com/res/v1/web/search',
       'exa':'https://api.exa.ai/search', 'tavily':'https://api.tavily.com/search'}

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None

def call(name, key, query=None, *, document=None):
    headers = {'Content-Type':'application/json','Accept':'application/json'}
    data = None
    url = URL[name]
    if name == 'brave':
        headers['X-Subscription-Token'] = key
        url += '?' + urlencode({'q':query,'count':5})
    else:
        if name == 'exa':
            headers['x-api-key'] = key
            args = {'query':query,'numResults':5,'contents':{'highlights':True}}
            if query is None:
                url = 'https://admin-api.exa.ai/team-management/credits'
        else:
            headers['Authorization'] = 'Bearer '+key
            args = {'query':query,'max_results':5}
            if query is None:
                url = 'https://api.tavily.com/usage'
        if document is not None:
            url,args = extract.payload(name,document)
            data = json.dumps(args).encode()
        elif query is not None:
            data = json.dumps(args).encode()
    try:
        with build_opener(NoRedirect).open(Request(url,data,headers),timeout=10) as response:
            return 200, json.loads(response.read(4000000)), response.headers
    except HTTPError as error:
        return error.code, {}, error.headers
    except (OSError, ValueError):
        return 0, {}, {}

def config():
    return json.loads(CONFIG.read_text())

def save(c):
    tmp = ROOT/secrets.token_hex(12)
    tmp.write_text(json.dumps(c,indent=2))
    tmp.replace(CONFIG)

def state(key):
    return STATE.setdefault(key,dict(id=hashlib.sha256(key.encode()).hexdigest()[:10],status='待验证',retry=0))

def record(key,code,headers):
    now = int(time.time())
    delay = headers.get('Retry-After','60')
    status = {200:'正常',401:'密钥失效',403:'无权限',402:'额度耗尽',432:'额度耗尽',429:'限流',0:'网络异常'}.get(code,f'HTTP {code}')
    wait = 0 if code==200 else 3600 if code in (401,402,403,432) else int(delay) if code==429 and delay.isdigit() else 60
    state(key).update(status=status,checked=now,retry=now+wait if wait else 0)

def refresh():
    if not SYNC.acquire(False):
        return
    try:
        c = config()
        for key in c['channels']['tavily']:
            code,body,headers = call('tavily',key)
            with LOCK:
                s = state(key)
                s['sync'] = code
                if code!=200:
                    if code in (401,403): record(key,code,headers)
                    continue
                a,k = body.get('account',{}),body.get('key',{})
                if not a: continue
                left = max(0,a['plan_limit']-a['plan_usage'])
                s.update(quota=f'套餐剩余 {left} / {a["plan_limit"]}',at=int(time.time()))
                if k.get('limit') is not None:
                    s['quota'] += f' · Key {k["usage"]}/{k["limit"]}'
                    if k['usage']>=k['limit']:
                        record(key,432,{})
                        continue
                if s['status'] in ('待验证','密钥失效','无权限'):
                    record(key,200,{})
        if c.get('exa_service'):
            code,b,_ = call('exa',c['exa_service'])
            if code==200 and 'credits_usd' in b:
                with LOCK:
                    for key in c['channels']['exa']:
                        state(key).update(quota=f'团队余额 ${b["credits_usd"]}',at=int(time.time()))
    finally:
        SYNC.release()

def periodic():
    while True:
        try: refresh()
        except Exception: print('Quota sync failed',flush=True)
        time.sleep(60)

def route(query, *, operation="search"):
    c = config()
    start = time.monotonic()
    attempts = []
    fetching = operation=='fetch'
    names = c.get('fetch_order',extract.PROVIDERS) if fetching else c['channels']
    if fetching: extract.public_url(query)
    for name in names:
        keys = c['channels'][name]
        if fetching and name in c.get('fetch_off',[]): continue
        if name in c.get('off',[]): continue
        with LOCK:
            ordered = sorted(keys,key=lambda k:state(k).get('used',0))
        for key in ordered:
            with LOCK:
                s = state(key)
                if s['retry']>time.time(): continue
                s['used'] = time.time()
            if fetching:
                code,b,h = call(name,key,document=query)
            else:
                code,b,h = call(name,key,query)
            results = []
            if fetching and code==200:
                text = extract.markdown(name,b)
                if not text: code=422
            elif code==200:
                try:
                    rows = (b['web'] if name=='brave' else b)['results']
                    for r in rows:
                        text = r.get('description') or r.get('content') or ' '.join(r.get('highlights') or [])
                        results.append(dict(title=r.get('title'),url=r['url'],snippet=text[:1200]))
                except (KeyError,TypeError,AttributeError): code=502
            with LOCK:
                if not fetching or code not in (400,404,422): record(key,code,h)
                if name=='brave' and h.get('X-RateLimit-Remaining'):
                    s.update(quota='限流窗口剩余 '+h['X-RateLimit-Remaining'],reset=h.get('X-RateLimit-Reset'),at=int(time.time()))
                attempts.append([name,s['id'],code])
            if code==200:
                if name=='tavily' or (name=='exa' and c.get('exa_service')):
                    threading.Thread(target=refresh,daemon=True).start()
                break
            if fetching and code in (400,404,422): break
            if code==400: break
        if attempts and (attempts[-1][-1]==200 or (not fetching and attempts[-1][-1]==400)): break
    ok = bool(attempts and attempts[-1][-1]==200)
    with LOCK, db:
        db.execute('insert into logs values(?,?,?,?,?)',(int(time.time()),'[fetch] '+query.split('?')[0] if fetching else '[search] '+query,int((time.monotonic()-start)*1000),ok,json.dumps(attempts)))
        db.execute('delete from logs where ts < unixepoch()-604800')
    if ok and fetching: return 200,dict(markdown=text,attempts=attempts)
    if ok: return 200,dict(provider=name,results=results,attempts=attempts)
    return (400 if attempts and attempts[-1][-1]==400 else 503),dict(error='抓取失败' if fetching else '搜索失败',attempts=attempts)

def admin(action,p):
    with LOCK:
        c = config()
        channels = c['channels']
        name = p.get('name')
        if action=='status':
            logs = db.execute('select * from logs order by rowid desc limit 30').fetchall()
            today = db.execute("select count(*),sum(ok) from logs where date(ts,'unixepoch','localtime')=date('now','localtime')").fetchone()
            return dict(fetch_order=c.get("fetch_order",extract.PROVIDERS),fetch_off=c.get("fetch_off",[]),today=today,logs=logs,off=c.get('off',[]),channels={n:[state(k).copy() for k in keys] for n,keys in channels.items()})
        if name not in URL: raise ValueError
        off = c.setdefault('off',[])
        if action in ('fetch_first','fetch_toggle'):
            if name not in extract.PROVIDERS: raise ValueError
            disabled=c.setdefault('fetch_off',[])
            if action=='fetch_first': c['fetch_order']=[name]+[n for n in extract.PROVIDERS if n!=name]
            elif name in disabled: disabled.remove(name)
            else: disabled.append(name)
        elif action=='toggle':
            if name in off: off.remove(name)
            else: off.append(name)
        elif action=='first': c['channels']={name:channels[name],**channels}
        elif action=='import':
            for key in p['keys'].split():
                if not key.isascii() or not key.isprintable() or len(key)<10: raise ValueError
                if key not in channels[name]: channels[name].append(key)
        elif action=='remove': channels[name]=[k for k in channels[name] if state(k)['id']!=p['id']]
        else: raise ValueError
        save(c)
        return {}

class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def send(self,code,obj):
        html = isinstance(obj,bytes)
        self.send_response(code)
        self.send_header('Content-Type',('text/html' if html else 'application/json')+'; charset=utf-8')
        self.send_header('Cache-Control','no-store')
        self.send_header('Content-Security-Policy',"default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(obj if html else json.dumps(obj).encode())
    def do_GET(self):
        if self.path!='/': return self.send(404,{})
        self.send(200,Path(__file__).with_name('index.html').read_bytes())
    def do_POST(self):
        if not hmac.compare_digest(self.headers.get('Authorization','').encode(),('Bearer '+config()['token']).encode()):
            return self.send(401,{})
        try:
            length = int(self.headers.get('Content-Length','0'))
            if not 0<length<=65536: raise ValueError
            p = json.loads(self.rfile.read(length))
            if not isinstance(p,dict): raise ValueError
            if self.path=='/v1/fetch':
                return self.send(*route(p['url'],operation='fetch'))
            if self.path=='/v1/search':
                q = p['query'].strip()
                if not 0<len(q)<=1000: raise ValueError
                return self.send(*route(q))
            if self.path=='/refresh':
                refresh()
                return self.send(200,{})
            self.send(200,admin(self.path[1:],p))
        except (KeyError,TypeError,AttributeError,ValueError): self.send(400,{})

if __name__=='__main__':
    os.umask(0o077)
    ROOT.mkdir(mode=0o700,parents=True,exist_ok=True)
    if not CONFIG.exists(): save(dict(token=secrets.token_urlsafe(32),channels={n:[] for n in URL}))
    db = sqlite3.connect(ROOT/'logs.sqlite',check_same_thread=False)
    db.execute('create table if not exists logs(ts integer,q text,ms integer,ok integer,attempts text)')
    server = ThreadingHTTPServer(('127.0.0.1',4785),Handler)
    threading.Thread(target=periodic,daemon=True).start()
    server.serve_forever()
