import { hex, sha256 } from "./crypto.js";
import { sendEmail, sendWhatsApp } from "./delivery.js";
import { page, pageCsp } from "./page.js";

const MAX_BODY = 1024;
const HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
};
const CALL_EMERGENCY_SERVICES = "Please call emergency services.";

function json(body, status) {
  return Response.json(body, { status, headers: HEADERS });
}

async function findSticker(key, config) {
  if (!key || !/^[A-Za-z0-9]{32}$/.test(key) || !config) return null;
  try {
    const stickers = JSON.parse(config);
    const hash = hex(await sha256(key));
    const sticker = stickers?.[hash];
    return typeof sticker === "string" && /^[a-z0-9-]{1,20}$/.test(sticker) ? sticker : null;
  } catch {
    return null;
  }
}

async function readLocation(request) {
  if (!request.body || Number(request.headers.get("content-length")) > MAX_BODY) return null;

  const reader = request.body.getReader();
  const body = new Uint8Array(MAX_BODY);
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (size + value.byteLength > MAX_BODY) {
      await reader.cancel().catch(() => {});
      return null;
    }
    body.set(value, size);
    size += value.byteLength;
  }

  const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(0, size)));
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (data.denied === true) return { denied: true };

  const { lat, lon, accuracy } = data;
  if (![lat, lon, accuracy].every(Number.isFinite)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180 || accuracy < 0 || accuracy > 100_000) return null;
  return { lat, lon, accuracy };
}

async function reserveAlert(db, bucket, limit) {
  try {
    // A single row holds the current UTC hour. A delayed request cannot reset a newer bucket.
    const row = await db.prepare(`
      INSERT INTO hourly_quota (id, bucket, submissions) VALUES (1, ?1, 1)
      ON CONFLICT(id) DO UPDATE SET bucket = excluded.bucket,
        submissions = CASE WHEN hourly_quota.bucket = excluded.bucket THEN hourly_quota.submissions + 1 ELSE 1 END
      WHERE hourly_quota.bucket < excluded.bucket
        OR (hourly_quota.bucket = excluded.bucket AND hourly_quota.submissions < ?2)
      RETURNING submissions
    `).bind(bucket, limit).first();
    return row !== null;
  } catch {
    console.warn("Unable to reserve an alert slot");
    return null;
  }
}

async function releaseAlert(db, bucket) {
  try {
    await db.prepare(`
      UPDATE hourly_quota SET submissions = submissions - 1
      WHERE id = 1 AND bucket = ?1 AND submissions > 0
    `).bind(bucket).run();
  } catch {
    console.warn("Unable to release an alert slot");
  }
}

function alertMessage(rider, sticker, location, ip, now) {
  const locationLines = location.denied
    ? ["UNVERIFIED: the person who scanned did not share a location.", `Their IP: ${ip}`]
    : [`Location: https://maps.google.com/?q=${location.lat.toFixed(6)},${location.lon.toFixed(6)} (accuracy ${location.accuracy.toFixed(0)} m)`];
  return [
    `Someone pressed the SOS button on ${rider}'s ${sticker} sticker.`,
    ...locationLines,
    `Time: ${now.toISOString()}`,
    `Try calling ${rider} first.`,
  ].join("\n");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const sticker = url.pathname === "/" && await findSticker(url.searchParams.get("k"), env.STICKER_HASHES);
    if (!sticker) {
      return new Response("Not found", { status: 404, headers: HEADERS });
    }

    const rider = env.RIDER_NAME?.trim() || "the rider";
    if (request.method === "GET") {
      return new Response(page(rider), {
        headers: { ...HEADERS, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": await pageCsp() },
      });
    }
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { ...HEADERS, Allow: "GET, POST" } });
    }

    const location = await readLocation(request).catch(() => null);
    if (!location) return json({ ok: false, error: `Invalid request. ${CALL_EMERGENCY_SERVICES}` }, 400);

    const now = new Date();
    const bucket = Math.floor(now.getTime() / 3_600_000);
    const configuredLimit = Number(env.MAX_ALERTS_PER_HOUR);
    const limit = Number.isSafeInteger(configuredLimit) && configuredLimit > 0 ? configuredLimit : 3;
    const reserved = await reserveAlert(env.DB, bucket, limit);
    if (reserved === false) {
      return json({ ok: false, error: `The hourly alert limit has been reached. ${CALL_EMERGENCY_SERVICES}` }, 429);
    }

    const message = alertMessage(rider, sticker, location, request.headers.get("CF-Connecting-IP") || "unknown", now);
    const [email, whatsapp] = await Promise.all([sendEmail(env, `SOS${location.denied ? " (no location)" : ""}: ${rider}`, message, now), sendWhatsApp(env, message)]);
    console.log("Alert submission", { email, whatsapp });
    if (email || whatsapp) return json({ ok: true }, 200);
    if (email === null || whatsapp === null) {
      return json({ ok: false, error: `Could not confirm that the alert was submitted. ${CALL_EMERGENCY_SERVICES}` }, 502);
    }
    if (reserved) await releaseAlert(env.DB, bucket);
    return json({ ok: false, retryable: true, error: `Alert could not be submitted. ${CALL_EMERGENCY_SERVICES} You can also try again.` }, 502);
  },
};
