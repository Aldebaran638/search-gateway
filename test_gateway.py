import unittest
from unittest.mock import patch
import gateway as g

class Search(unittest.TestCase):
    def setUp(self):
        g.STATE.clear()
        g.db=g.sqlite3.connect(':memory:')
        g.db.execute('create table logs(ts,q,ms,ok,attempts)')
        self.addCleanup(g.db.close)
        self.config=patch.object(g,'config',return_value={'channels':{'brave':['a','b'],'exa':['c'],'tavily':['d']}})
        self.config.start()
        self.addCleanup(self.config.stop)

    @patch.object(g,'call')
    def test_fallback(self,call):
        call.side_effect=[(401,{},{}),(429,{},{}),(200,{'results':[{'url':'https://example.org'}]},{}),(200,{'results':[]},{})]
        self.assertEqual(g.route('example')[1]['provider'],'exa')
        self.assertEqual(len(g.route('again')[1]['attempts']),1)
        self.assertNotIn('secret',str(g.admin('status',{})))
        self.assertEqual(g.admin('status',{})['today'],(2,2))

    @patch.object(g,'call')
    def test_quota(self,call):
        call.return_value=(200,{'account':{'plan_limit':100,'plan_usage':10},'key':{'limit':5,'usage':5}}, {})
        g.refresh()
        self.assertEqual(g.state('d')['status'],'额度耗尽')
        self.assertIn('90 / 100',g.state('d')['quota'])

    @patch.object(g,'call')
    def test_rotation(self,call):
        call.return_value=(200,{'web':{'results':[]}},{'X-RateLimit-Remaining':'1,9'})
        for _ in range(2): self.assertEqual(g.route('q')[0],200)
        self.assertEqual([a.args[1] for a in call.call_args_list],['a','b'])

    @patch.object(g,'call',return_value=(0,{},{}))
    def test_private(self,call):
        for url in ['http://localhost','https://user:pass@example.org','https://example.org/?token=x','http://127.0.0.1','http://[::1]','file:///tmp/doc']:
            with self.assertRaises(ValueError): g.route(url,operation='fetch')
        with patch('socket.getaddrinfo',return_value=[(0,0,0,'',('192.168.1.2',0))]):
            with self.assertRaises(ValueError): g.route('https://example.org',operation='fetch')
        call.assert_not_called()

    @patch('socket.getaddrinfo',return_value=[(0,0,0,'',('8.8.8.8',0))])
    @patch.object(g,'call')
    def test_fetch(self,call,dns):
        call.side_effect=[(200,{'results':[]},{}),(200,{'results':[{'text':'# Public'}]}, {})]
        status,data=g.route('https://example.org',operation='fetch')
        self.assertEqual((status,data['markdown']),(200,'# Public'))
        self.assertEqual([a.args[0] for a in call.call_args_list],['tavily','exa'])
        self.assertEqual(g.state('d')['retry'],0)

    @patch.object(g,'call',return_value=(0,{},{}))
    def test_outage(self,call):
        self.assertEqual(g.route('q')[0],503)
        self.assertEqual(g.route('q')[1]['attempts'],[])
