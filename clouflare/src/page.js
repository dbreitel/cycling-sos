import { sha256 } from "./crypto.js";

const SCRIPT = `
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
`;

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

export function page(rider) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cyclist SOS</title>
<style>
body { font-family: system-ui, sans-serif; max-width: 30rem; margin: 2rem auto; padding: 0 1rem; text-align: center; }
button { font-size: 1.4rem; padding: 1rem; width: 100%; border: 0; border-radius: .5rem; color: #fff; background: #c62828; }
#confirm { background: #8e0000; }
.link { background: none; color: #555; text-decoration: underline; font-size: 1rem; padding: .75rem; }
</style></head><body>
<h1>This bike belongs to ${escapeHtml(rider)}</h1>
<p><strong>Only press if the rider is hurt or unresponsive.</strong></p>
<p>If the rider is seriously hurt, call emergency services first.</p>
<p>The alert shares your location with the rider's contact. If your location is unavailable, it includes your IP address instead.</p>
<button id="ask">Notify family</button>
<button id="confirm" hidden>Yes, the rider needs help. Send alert</button>
<button id="nolocation" class="link" hidden>Send without location</button>
<p id="status" role="status"></p>
<script>${SCRIPT}</script>
</body></html>`;
}

export async function pageCsp() {
  const hash = btoa(String.fromCharCode(...await sha256(SCRIPT)));
  return `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`;
}
