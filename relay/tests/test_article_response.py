import base64
import unittest
from urllib.parse import urlencode

from weread_client import ArticleResponseError, ArticleValidationError, WeReadClient
import test_original_url as old_tests

SHORT = old_tests.SHORT

BODY = '<div id="js_content"><p>这是一个模拟读者正文。这里有足够的文字用于核对正常正文与原文链接是否分开诊断。</p></div>'
IMAGE_BODY = '<section class="rich_media_content"><img data-src="https://example.invalid/sample.png"></section>'
WR = 'WR' + 'a' * 70


def metadata(link):
    return '<meta property="og:url" content="' + link.replace("&", "&amp;") + '">'


def account_url(account):
    encoded = base64.b64encode(account.encode()).decode()
    return 'https://mp.weixin.qq.com/s?' + urlencode(
        {"__biz": encoded, "mid": "100", "idx": "1", "sn": "sample"}
    )


class ArticleResponseTests(unittest.TestCase):
    def setUp(self):
        self.helper = old_tests.OriginalUrlTests()
        self.book = 'MP_WXS_123'

    def call(self, payload, *, include_content=True):
        import requests
        from unittest.mock import Mock, patch
        from weread_client import Credentials

        response = self.helper.response(payload=payload)
        session = Mock(cookies=requests.cookies.RequestsCookieJar())
        session.get.return_value = response
        with patch('weread_client.requests.Session', return_value=session):
            result, _ = WeReadClient(min_interval=0).web_article_url(
                Credentials('123', 'test-only'), self.book, WR, include_content=include_content
            )
        return result

    def test_separate_shape_empty_and_missing_body(self):
        cases = [
            ({"data": {"html": BODY}}, "UPSTREAM_CONTENT_SHAPE"),
            ({"html": None}, "UPSTREAM_CONTENT_SHAPE"),
            ({"html": "   "}, "UPSTREAM_BODY_EMPTY"),
            ({"html": metadata(SHORT)}, "ARTICLE_BODY_MISSING"),
            ({"html": '<div id="js_content"><script>only a script</script></div>'}, "ARTICLE_BODY_MISSING"),
        ]
        for payload, expected in cases:
            with self.subTest(expected=expected), self.assertRaises(ArticleResponseError) as caught:
                self.call(payload)
            self.assertEqual(caught.exception.code, expected)

    def test_body_without_same_page_original_is_withheld(self):
        source = f'{BODY}<a href="{SHORT}">其他文章</a>'
        with self.assertRaises(ArticleResponseError) as caught:
            self.call({"html": source})
        self.assertEqual(caught.exception.code, "ARTICLE_BODY_WITHOUT_OFFICIAL_URL")
        self.assertNotIn(BODY, str(caught.exception))

    def test_link_only_contract(self):
        self.assertEqual(self.call({"html": metadata(SHORT)}, include_content=False), SHORT)
        with self.assertRaises(ArticleResponseError) as caught:
            self.call({"html": BODY}, include_content=False)
        self.assertEqual(caught.exception.code, "MISSING_ORIGINAL_URL")

    def test_short_long_and_image_body_contract(self):
        for url, body in [(SHORT, BODY), (account_url("123"), BODY), (SHORT, IMAGE_BODY)]:
            with self.subTest(url=url, body=body):
                source = metadata(url) + body
                self.assertEqual(self.call({"html": source}), {"html": source, "url": url})

    def test_official_metadata_for_other_account_refused(self):
        for include in (True, False):
            with self.assertRaises(ArticleResponseError) as caught:
                self.call({"html": metadata(account_url("456"))+BODY}, include_content=include)
            self.assertEqual(caught.exception.code, "ARTICLE_ACCOUNT_MISMATCH")

    def test_malformed_official_account_is_unverifiable(self):
        invalid = 'https://mp.weixin.qq.com/s?__biz=not-an-id&mid=1&idx=1&sn=sample'
        with self.assertRaises(ArticleResponseError) as caught:
            self.call({"html": metadata(invalid)+BODY})
        self.assertEqual(caught.exception.code, "ARTICLE_ACCOUNT_UNVERIFIED")

    def test_validation_wins_over_body_fields(self):
        with self.assertRaises(ArticleValidationError):
            self.call({"errCode": -2041, "html": metadata(SHORT)+BODY})

    def test_protected_http_response_has_only_safe_error(self):
        from unittest.mock import Mock, patch
        from platform_service import Handler
        handler=Mock(path='/api/v2/platform/mps/MP_WXS_123/article-content')
        error=ArticleResponseError("ARTICLE_BODY_WITHOUT_OFFICIAL_URL")
        with patch('platform_service.APP.article_content', side_effect=error):
            Handler.do_GET(handler)
        handler.send_json.assert_called_once_with(400, {
            "code": "ARTICLE_BODY_WITHOUT_OFFICIAL_URL", "message": str(error),
        })

