import hashlib
import json
import os
import unittest
from unittest import mock

os.environ["STICKER_HASHES"] = json.dumps({hashlib.sha256(b"goodkey").hexdigest(): "helmet"})
os.environ["RIDER_NAME"] = "<Diego>"
os.environ["MAX_ALERTS_PER_HOUR"] = "2"

import handler  # noqa: E402


class ConditionalFail(Exception):
    response = {"Error": {"Code": "ConditionalCheckFailedException"}}


class FakeDdb:
    def __init__(self):
        self.counts = {}

    def update_item(self, Key, ExpressionAttributeValues, **_):
        pk, limit = Key["pk"]["S"], int(ExpressionAttributeValues[":max"]["N"])
        if self.counts.get(pk, 0) >= limit:
            raise ConditionalFail()
        self.counts[pk] = self.counts.get(pk, 0) + 1


def event(method="POST", key="goodkey", body=None):
    return {
        "requestContext": {"http": {"method": method, "sourceIp": "1.2.3.4"}},
        "queryStringParameters": {"k": key} if key else None,
        "body": json.dumps(body) if body is not None else None,
    }


LOC = {"lat": 32.08, "lon": 34.78, "accuracy": 12}


class HandlerTest(unittest.TestCase):
    def setUp(self):
        handler.sns, handler.ddb, handler.ssm = mock.Mock(), FakeDdb(), mock.Mock()
        handler.ssm.get_parameters.return_value = {"Parameters": []}  # whatsapp not configured

    def test_bad_or_missing_key_is_404(self):
        self.assertEqual(handler.lambda_handler(event("GET", key="nope"), None)["statusCode"], 404)
        self.assertEqual(handler.lambda_handler(event("GET", key=None), None)["statusCode"], 404)

    def test_get_page_escapes_name_and_sets_headers(self):
        r = handler.lambda_handler(event("GET"), None)
        self.assertEqual(r["statusCode"], 200)
        self.assertIn("&lt;Diego&gt;", r["body"])
        self.assertNotIn("<Diego>", r["body"])
        self.assertIn("noindex", r["headers"]["X-Robots-Tag"])
        self.assertEqual(r["headers"]["Referrer-Policy"], "no-referrer")
        self.assertIn(handler.SCRIPT_HASH, r["headers"]["Content-Security-Policy"])

    def test_invalid_payloads_rejected(self):
        for body in ({"lat": 91, "lon": 0, "accuracy": 1}, {"lat": "x"}, {"lat": 1}, ["a"], {"lat": "nan", "lon": 0, "accuracy": 1}):
            self.assertEqual(handler.lambda_handler(event(body=body), None)["statusCode"], 400, body)
        big = event(body={"denied": True, "pad": "x" * 2000})
        self.assertEqual(handler.lambda_handler(big, None)["statusCode"], 400)
        handler.sns.publish.assert_not_called()

    def test_alert_with_location(self):
        r = handler.lambda_handler(event(body=LOC), None)
        self.assertEqual(r["statusCode"], 200)
        msg = handler.sns.publish.call_args.kwargs["Message"]
        self.assertIn("helmet sticker", msg)
        self.assertIn("maps.google.com/?q=32.080000,34.780000", msg)

    def test_alert_location_denied_includes_ip(self):
        handler.lambda_handler(event(body={"denied": True}), None)
        msg = handler.sns.publish.call_args.kwargs["Message"]
        self.assertIn("not shared", msg)
        self.assertIn("1.2.3.4", msg)

    def test_rate_limit(self):
        codes = [handler.lambda_handler(event(body=LOC), None)["statusCode"] for _ in range(3)]
        self.assertEqual(codes, [200, 200, 429])
        self.assertEqual(handler.sns.publish.call_count, 2)

    def test_rate_limiter_error_fails_open(self):
        handler.ddb = mock.Mock()
        handler.ddb.update_item.side_effect = RuntimeError("dynamo down")
        self.assertEqual(handler.lambda_handler(event(body=LOC), None)["statusCode"], 200)

    def test_whatsapp_failure_does_not_block_email(self):
        handler.ssm.get_parameters.side_effect = RuntimeError("ssm down")
        self.assertEqual(handler.lambda_handler(event(body=LOC), None)["statusCode"], 200)
        handler.sns.publish.assert_called_once()

    def test_whatsapp_sent_when_email_fails(self):
        handler.sns.publish.side_effect = RuntimeError("sns down")
        handler.ssm.get_parameters.return_value = {"Parameters": [
            {"Name": "/cycling-sos/callmebot_phone", "Value": "+972500000000"},
            {"Name": "/cycling-sos/callmebot_apikey", "Value": "secret"},
        ]}
        resp = mock.MagicMock(status=200)
        resp.__enter__.return_value = resp
        with mock.patch("urllib.request.urlopen", return_value=resp) as urlopen:
            r = handler.lambda_handler(event(body=LOC), None)
        self.assertEqual(r["statusCode"], 200)
        self.assertIn("apikey=secret", urlopen.call_args.args[0])

    def test_all_channels_fail_is_502(self):
        handler.sns.publish.side_effect = RuntimeError("sns down")
        self.assertEqual(handler.lambda_handler(event(body=LOC), None)["statusCode"], 502)


if __name__ == "__main__":
    unittest.main()
