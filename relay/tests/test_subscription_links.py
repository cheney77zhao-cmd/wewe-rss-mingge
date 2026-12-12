
import unittest
from weread_client import WeReadClient

class SubscriptionLinkTests(unittest.TestCase):
 def test_only_verified_original_metadata_is_kept(self):
  original='https://mp.weixin.qq.com/s?__biz=MTIz&mid=1&idx=1&sn=signature'
  entry={'review':{'reviewId':'WR'+'a'*70,'title':'test','mpInfo':{'time':123,'original_url':original}}}
  parse=lambda:WeReadClient._parse_articles({'data':[entry]},'MP_WXS_123')[0]
  self.assertEqual(parse().original_url,original)
  entry['review']['mpInfo']['original_url']=original.replace('MTIz','NDU2')
  self.assertEqual(parse().original_url,'')
  entry['review']['mpInfo'].pop('original_url')
  entry['review']['mpInfo']['url']=original
  self.assertEqual(parse().original_url,'')
  entry['review']['mpInfo']['original_url']='https://mp.weixin.qq.com/s/'+entry['review']['reviewId']
  self.assertEqual(parse().original_url,'')

