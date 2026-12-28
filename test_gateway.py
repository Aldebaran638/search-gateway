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
        self.assertEqual(g.search('example')[1]['provider'],'exa')
        self.assertEqual(len(g.search('again')[1]['attempts']),1)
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
        for _ in range(2): self.assertEqual(g.search('q')[0],200)
        self.assertEqual([a.args[1] for a in call.call_args_list],['a','b'])

    @patch.object(g,'call',return_value=(0,{},{}))
    def test_outage(self,call):
        self.assertEqual(g.search('q')[0],503)
        self.assertEqual(g.search('q')[1]['attempts'],[])
