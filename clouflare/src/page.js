import { sha256 } from "./crypto.js";

const SCRIPT = `
const s = document.getElementById('status');
const ask = document.getElementById('ask');
const confirm = document.getElementById('confirm');
const unknown = 'Could not confirm that the alert was submitted. Please call emergency services.';
const send = async (body) => {
  try {
    const response = await fetch(location.href, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
    const result = await response.json().catch(() => null);
    if (response.ok && result?.ok === true) {
      s.textContent = 'Alert submitted. Thank you.';
    } else if (response.status === 429 && !result?.error) {
      s.textContent = 'The alert service is busy. Please call emergency services. You can also try again.';
      confirm.disabled = false;
    } else {
      s.textContent = result?.error || unknown;
      if (result?.retryable === true) confirm.disabled = false;
    }
  } catch {
    s.textContent = unknown;
  }
};
ask.onclick = () => {
  ask.hidden = true;
  confirm.hidden = false;
  confirm.focus();
};
confirm.onclick = () => {
  confirm.disabled = true;
  s.textContent = 'Getting location...';
  if (!navigator.geolocation) return send({denied: true});
  navigator.geolocation.getCurrentPosition(
    p => { s.textContent = 'Sending...'; send({lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy}); },
    () => { s.textContent = 'Sending without location...'; send({denied: true}); },
    {enableHighAccuracy: true, timeout: 15000, maximumAge: 60000});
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
</style></head><body>
<h1>This bike belongs to ${escapeHtml(rider)}</h1>
<p><strong>Only press if the rider is hurt or unresponsive.</strong></p>
<p>If the rider is seriously hurt, call emergency services first.</p>
<p>The alert shares your location with the rider's contact. If your location is unavailable, it includes your IP address instead.</p>
<button id="ask">Notify family</button>
<button id="confirm" hidden>Yes, the rider needs help. Send alert</button>
<p id="status" role="status"></p>
<script>${SCRIPT}</script>
</body></html>`;
}

export async function pageCsp() {
  const hash = btoa(String.fromCharCode(...await sha256(SCRIPT)));
  return `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`;
}
