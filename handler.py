import base64
import hashlib
import html
import json
import math
import os
import time
import urllib.parse
import urllib.request

RIDER = os.environ.get("RIDER_NAME", "the rider")
STICKERS = json.loads(os.environ.get("STICKER_HASHES", "{}"))  # sha256(key) -> sticker name
TOPIC_ARN = os.environ.get("TOPIC_ARN", "")
TABLE = os.environ.get("TABLE_NAME", "")
SSM_PREFIX = os.environ.get("SSM_PREFIX", "/cycling-sos/")
MAX_PER_HOUR = int(os.environ.get("MAX_ALERTS_PER_HOUR", "3"))
MAX_BODY = 1024

sns = ddb = ssm = None


def _clients():
    global sns, ddb, ssm
    if sns is None:
        import boto3

        sns, ddb, ssm = boto3.client("sns"), boto3.client("dynamodb"), boto3.client("ssm")


SCRIPT = """
const s = document.getElementById('status');
const send = (body) => fetch(location.href, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})
  .then(r => r.json()).then(j => { s.textContent = j.ok ? 'Family notified. Thank you.' : (j.error || 'Failed. Please call emergency services.'); })
  .catch(() => { s.textContent = 'Failed. Please call emergency services.'; });
document.getElementById('ask').onclick = () => { document.getElementById('ask').hidden = true; document.getElementById('confirm').hidden = false; };
document.getElementById('confirm').onclick = () => {
  document.getElementById('confirm').disabled = true;
  s.textContent = 'Getting location...';
  if (!navigator.geolocation) return send({denied: true});
  navigator.geolocation.getCurrentPosition(
    p => { s.textContent = 'Sending...'; send({lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy}); },
    () => { s.textContent = 'Sending without location...'; send({denied: true}); },
    {enableHighAccuracy: true, timeout: 15000, maximumAge: 60000});
};
"""
SCRIPT_HASH = base64.b64encode(hashlib.sha256(SCRIPT.encode()).digest()).decode()

PAGE = """<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cyclist SOS</title>
<style>
body {{ font-family: system-ui, sans-serif; max-width: 30rem; margin: 2rem auto; padding: 0 1rem; text-align: center; }}
button {{ font-size: 1.4rem; padding: 1rem; width: 100%; border: 0; border-radius: .5rem; color: #fff; background: #c62828; }}
#confirm {{ background: #8e0000; }}
</style></head><body>
<h1>This bike belongs to {rider}</h1>
<p><strong>Only press if the rider is hurt or unresponsive.</strong></p>
<p>This sends your location to the rider's family. If the rider is seriously hurt, call emergency services first.</p>
<button id="ask">Notify family</button>
<button id="confirm" hidden>Yes, the rider needs help. Send alert</button>
<p id="status" role="status"></p>
<script>{script}</script>
</body></html>"""

BASE_HEADERS = {
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
}


def _resp(status, body, content_type="application/json", extra=None):
    headers = {**BASE_HEADERS, "Content-Type": content_type, **(extra or {})}
    if content_type == "application/json":
        body = json.dumps(body)
    return {"statusCode": status, "headers": headers, "body": body}


def _sticker(event):
    key = (event.get("queryStringParameters") or {}).get("k", "")
    return STICKERS.get(hashlib.sha256(key.encode()).hexdigest()) if key else None


def _parse(event):
    body = event.get("body") or ""
    if event.get("isBase64Encoded"):
        body = base64.b64decode(body).decode()
    if len(body) > MAX_BODY:
        return None
    data = json.loads(body)
    if data.get("denied") is True:
        return {"denied": True}
    lat, lon, acc = (float(data[k]) for k in ("lat", "lon", "accuracy"))
    if not all(math.isfinite(v) for v in (lat, lon, acc)):
        return None
    if not (-90 <= lat <= 90 and -180 <= lon <= 180 and 0 <= acc <= 100_000):
        return None
    return {"lat": lat, "lon": lon, "accuracy": acc}


def _allowed(now):
    # ponytail: fixed hourly window, so up to 2x MAX_PER_HOUR across an hour boundary; sliding window if that matters
    bucket = int(now // 3600)
    try:
        ddb.update_item(
            TableName=TABLE,
            Key={"pk": {"S": str(bucket)}},
            UpdateExpression="ADD c :one SET expires_at = :exp",
            ConditionExpression="attribute_not_exists(c) OR c < :max",
            ExpressionAttributeValues={
                ":one": {"N": "1"},
                ":max": {"N": str(MAX_PER_HOUR)},
                ":exp": {"N": str((bucket + 2) * 3600)},
            },
        )
        return True
    except Exception as e:
        if getattr(e, "response", {}).get("Error", {}).get("Code") == "ConditionalCheckFailedException":
            return False
        print(f"rate limiter error, failing open: {type(e).__name__}")
        return True


def _message(sticker, loc, ip, now):
    lines = [f"Someone pressed the SOS button on {RIDER}'s {sticker} sticker."]
    if loc.get("denied"):
        lines.append(f"Location: not shared by the person who scanned. Their IP: {ip}")
    else:
        lines.append(f"Location: https://maps.google.com/?q={loc['lat']:.6f},{loc['lon']:.6f} (accuracy {loc['accuracy']:.0f} m)")
    lines.append(f"Time: {time.strftime('%Y-%m-%d %H:%M:%S UTC', time.gmtime(now))}")
    lines.append(f"Try calling {RIDER} first.")
    return "\n".join(lines)


def _send_email(msg):
    try:
        sns.publish(TopicArn=TOPIC_ARN, Subject=f"SOS: {RIDER}"[:100], Message=msg)
        return True
    except Exception as e:
        print(f"sns failed: {type(e).__name__}")
        return False


def _send_whatsapp(msg):
    try:
        names = [SSM_PREFIX + "callmebot_phone", SSM_PREFIX + "callmebot_apikey"]
        params = ssm.get_parameters(Names=names, WithDecryption=True)["Parameters"]
        vals = {p["Name"]: p["Value"] for p in params}
        if len(vals) != 2:
            print("callmebot not configured, skipping")
            return False
        q = urllib.parse.urlencode({"phone": vals[names[0]], "text": msg, "apikey": vals[names[1]]})
        with urllib.request.urlopen(f"https://api.callmebot.com/whatsapp.php?{q}", timeout=5) as r:
            return 200 <= r.status < 300
    except Exception as e:
        # never log the exception text: it may contain the URL with the api key
        print(f"callmebot failed: {type(e).__name__}")
        return False


def lambda_handler(event, context):
    sticker = _sticker(event)
    if not sticker:
        return _resp(404, "Not found", "text/plain")

    method = event.get("requestContext", {}).get("http", {}).get("method", "GET")
    if method == "GET":
        csp = f"default-src 'none'; script-src 'sha256-{SCRIPT_HASH}'; style-src 'unsafe-inline'; connect-src 'self'"
        page = PAGE.format(rider=html.escape(RIDER), script=SCRIPT)
        return _resp(200, page, "text/html; charset=utf-8", {"Content-Security-Policy": csp})
    if method != "POST":
        return _resp(405, {"ok": False})

    try:
        loc = _parse(event)
    except (ValueError, KeyError, TypeError, AttributeError):
        loc = None
    if loc is None:
        return _resp(400, {"ok": False, "error": "Invalid request"})

    _clients()
    now = time.time()
    if not _allowed(now):
        return _resp(429, {"ok": False, "error": "Alert already sent recently. Please call emergency services."})

    ip = event.get("requestContext", {}).get("http", {}).get("sourceIp", "unknown")
    msg = _message(sticker, loc, ip, now)
    email_ok = _send_email(msg)
    whatsapp_ok = _send_whatsapp(msg)
    print(f"alert sticker={sticker} email={email_ok} whatsapp={whatsapp_ok}")
    if email_ok or whatsapp_ok:
        return _resp(200, {"ok": True})
    return _resp(502, {"ok": False, "error": "Could not notify family. Please call emergency services."})
