import base64
import hashlib
import html
import json
import math
import os
import time
import urllib.error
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
_fallback = {}  # bucket -> alerts sent while DynamoDB was failing, per warm container


def _clients():
    global sns, ddb, ssm
    if sns is None:
        import boto3
        from botocore.config import Config

        # Leave time for both delivery channels and a quota release within the Lambda deadline.
        # Repeating a publish or counter update after a lost response can apply it twice.
        config = Config(connect_timeout=1, read_timeout=2, retries={"total_max_attempts": 1})
        sns, ddb, ssm = (
            boto3.client("sns", config=config),
            boto3.client("dynamodb", config=config),
            boto3.client("ssm", config=config),
        )


SCRIPT = """
const s = document.getElementById('status');
const ask = document.getElementById('ask');
const confirm = document.getElementById('confirm');
const nolocation = document.getElementById('nolocation');
const unknown = 'Could not confirm that the alert was submitted. Please call emergency services.';
const send = async (body) => {
  confirm.disabled = true;
  nolocation.hidden = true;
  const retry = () => { confirm.disabled = false; nolocation.hidden = !body.denied; };
  try {
    const response = await fetch(location.href, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
    const result = await response.json().catch(() => null);
    if (response.ok && result?.ok === true) {
      s.textContent = 'Alert submitted. Thank you.';
    } else if (response.status === 429 && !result?.error) {
      s.textContent = 'The alert service is busy. Please call emergency services. You can also try again.';
      retry();
    } else {
      s.textContent = result?.error || unknown;
      if (result?.retryable === true) retry();
    }
  } catch {
    s.textContent = unknown;
  }
};
const noLocation = (text, canRetry) => {
  s.textContent = text + ' The alert is more useful with your location. If that is not possible, you can send it without location.';
  confirm.textContent = 'Try again';
  confirm.disabled = !canRetry;
  nolocation.hidden = false;
};
ask.onclick = () => {
  ask.hidden = true;
  confirm.hidden = false;
  confirm.focus();
};
confirm.onclick = () => {
  confirm.disabled = true;
  nolocation.hidden = true;
  s.textContent = 'Getting location...';
  if (!navigator.geolocation) return noLocation('This browser cannot share location.', false);
  navigator.geolocation.getCurrentPosition(
    p => { s.textContent = 'Sending...'; send({lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy}); },
    e => noLocation(e.code === 1
      ? 'Location is blocked. Allow location for this site in your browser settings, then tap Try again.'
      : 'Could not get your location. Tap Try again.', true),
    {enableHighAccuracy: true, timeout: 15000, maximumAge: 60000});
};
nolocation.onclick = () => {
  if (!nolocation.dataset.armed) {
    nolocation.dataset.armed = '1';
    nolocation.textContent = 'Tap again to send without location';
    return;
  }
  s.textContent = 'Sending without location...';
  send({denied: true});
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
.link {{ background: none; color: #555; text-decoration: underline; font-size: 1rem; padding: .75rem; }}
</style></head><body>
<h1>This bike belongs to {rider}</h1>
<p><strong>Only press if the rider is hurt or unresponsive.</strong></p>
<p>This sends your location to the rider's family. If the rider is seriously hurt, call emergency services first.</p>
<button id="ask">Notify family</button>
<button id="confirm" hidden>Yes, the rider needs help. Send alert</button>
<button id="nolocation" class="link" hidden>Send without location</button>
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


def _reserve_alert(bucket):
    # True reserves a slot, False means the bucket is full, and None allows sending without a confirmed reservation.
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
        # Fail open, but cap it: throttling is attacker-inducible since rejected conditional writes consume WCU.
        # ponytail: per-container count, so the ceiling is MAX x warm containers per hour.
        print(f"rate limiter error, using local fallback: {type(e).__name__}")
        n = _fallback.get(bucket, 0)
        if n >= MAX_PER_HOUR:
            return False
        _fallback.clear()
        _fallback[bucket] = n + 1
        return None


def _release_alert(bucket):
    try:
        ddb.update_item(
            TableName=TABLE,
            Key={"pk": {"S": str(bucket)}},
            UpdateExpression="ADD c :minus_one",
            ConditionExpression="c >= :one",
            ExpressionAttributeValues={":minus_one": {"N": "-1"}, ":one": {"N": "1"}},
        )
    except Exception as e:
        print(f"rate limiter release failed: {type(e).__name__}")


def _message(sticker, loc, ip, now):
    lines = [f"Someone pressed the SOS button on {RIDER}'s {sticker} sticker."]
    if loc.get("denied"):
        lines.append("UNVERIFIED: the person who scanned did not share a location.")
        lines.append(f"Their IP: {ip}")
    else:
        lines.append(f"Location: https://maps.google.com/?q={loc['lat']:.6f},{loc['lon']:.6f} (accuracy {loc['accuracy']:.0f} m)")
    lines.append(f"Time: {time.strftime('%Y-%m-%d %H:%M:%S UTC', time.gmtime(now))}")
    lines.append(f"Try calling {RIDER} first.")
    return "\n".join(lines)


def _rejected(status):
    # A timeout or server error can follow an accepted submission.
    return 400 <= status < 500 and status != 408


def _send_email(subject, msg):
    try:
        sns.publish(TopicArn=TOPIC_ARN, Subject=subject[:100], Message=msg)
        return True
    except Exception as e:
        print(f"sns failed: {type(e).__name__}")
        status = getattr(e, "response", {}).get("ResponseMetadata", {}).get("HTTPStatusCode", 0)
        return False if _rejected(status) else None


def _send_whatsapp(msg):
    try:
        names = [SSM_PREFIX + "callmebot_phone", SSM_PREFIX + "callmebot_apikey"]
        params = ssm.get_parameters(Names=names, WithDecryption=True)["Parameters"]
        vals = {p["Name"]: p["Value"] for p in params}
        if len(vals) != 2:
            print("callmebot not configured, skipping")
            return False
        q = urllib.parse.urlencode({"phone": vals[names[0]], "text": msg, "apikey": vals[names[1]]})
    except Exception as e:
        print(f"callmebot setup failed: {type(e).__name__}")
        return False

    try:
        with urllib.request.urlopen(f"https://api.callmebot.com/whatsapp.php?{q}", timeout=4) as r:
            return True if 200 <= r.status < 300 else None
    except urllib.error.HTTPError as e:
        print(f"callmebot failed: {type(e).__name__}")
        return False if _rejected(e.code) else None
    except Exception as e:
        # never log the exception text: it may contain the URL with the api key
        print(f"callmebot failed: {type(e).__name__}")
        return None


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
    bucket = int(now // 3600)
    reserved = _reserve_alert(bucket)
    if reserved is False:
        return _resp(429, {"ok": False, "error": "The hourly alert limit has been reached. Please call emergency services."})

    ip = event.get("requestContext", {}).get("http", {}).get("sourceIp", "unknown")
    msg = _message(sticker, loc, ip, now)
    subject = f"SOS (no location): {RIDER}" if loc.get("denied") else f"SOS: {RIDER}"
    email_ok = _send_email(subject, msg)
    whatsapp_ok = _send_whatsapp(msg)
    print(f"alert sticker={sticker} email={email_ok} whatsapp={whatsapp_ok}")
    if email_ok or whatsapp_ok:
        return _resp(200, {"ok": True})
    if email_ok is None or whatsapp_ok is None:
        return _resp(502, {"ok": False, "error": "Could not confirm that the alert was submitted. Please call emergency services."})
    if reserved:
        _release_alert(bucket)
    return _resp(502, {"ok": False, "retryable": True, "error": "Alert could not be submitted. Please call emergency services. You can also try again."})
