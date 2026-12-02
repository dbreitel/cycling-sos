import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { snsRequest } from "../src/delivery.js";
import worker from "../src/worker.js";

const key = "0123456789ABCDEFGHIJKLMNOPQRSTUV";
const url = `https://cycling-sos.example/?k=${key}`;
const topicArn = "arn:aws:sns:us-east-1:123456789012:cycling-sos-cloudflare";
const migration = readFileSync(new URL("../migrations/0001_hourly_quota.sql", import.meta.url), "utf8");

function setup(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(migration);
  const env = {
    DB: {
      prepare(sql) {
        const statement = sqlite.prepare(sql);
        return {
          bind(...values) {
            const params = Object.fromEntries(values.map((value, index) => [`?${index + 1}`, value]));
            return {
              async first() { return statement.get(params) ?? null; },
              async run() { return statement.run(params); },
            };
          },
        };
      },
    },
    RIDER_NAME: 'Test <Rider> "A"',
    MAX_ALERTS_PER_HOUR: "2",
    STICKER_HASHES: JSON.stringify({ [createHash("sha256").update(key).digest("hex")]: "helmet" }),
    SNS_TOPIC_ARN: topicArn,
    AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
    AWS_SECRET_ACCESS_KEY: "fixture-only",
  };
  return {
    env,
    get: (target = url) => worker.fetch(new Request(target), env),
    post: (body = '{"denied":true}') => worker.fetch(new Request(url, {
      method: "POST", headers: { "CF-Connecting-IP": "192.0.2.1" }, body,
    }), env),
    count: () => sqlite.prepare("SELECT submissions FROM hourly_quota").get()?.submissions,
  };
}

test("valid GET serves escaped HTML with a CSP hash matching the script", async t => {
  const { get } = setup(t);
  const response = await get();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const html = await response.text();
  assert.match(html, /Test &lt;Rider&gt; &quot;A&quot;/);
  assert.match(html, /includes your IP address/);
  const script = html.match(/<script>([^]*?)<\/script>/)[1];
  const hash = createHash("sha256").update(script).digest("base64");
  assert.ok(response.headers.get("content-security-policy").includes(`'sha256-${hash}'`));

});

function runPage(script, geolocation) {
  const elements = { status: {}, ask: {}, confirm: { focus() { this.focused = true; } }, nolocation: { hidden: true, dataset: {} } };
  const sent = [];
  runInNewContext(script, {
    document: { getElementById: id => elements[id] }, location: { href: url }, navigator: { geolocation },
    fetch: async (_, init) => { sent.push(JSON.parse(init.body)); return Response.json({ ok: true }); },
  });
  return { elements, sent };
}

async function pageScript(t) {
  const html = await (await setup(t).get()).text();
  return html.match(/<script>([^]*?)<\/script>/)[1];
}

test("page sends the location when the browser shares it", async t => {
  const { elements, sent } = runPage(await pageScript(t), {
    getCurrentPosition: ok => ok({ coords: { latitude: 32.08, longitude: 34.78, accuracy: 12 } }),
  });
  elements.ask.onclick();
  assert.equal(elements.confirm.focused, true);
  elements.confirm.onclick();
  await new Promise(resolve => setTimeout(resolve));
  assert.deepEqual(sent, [{ lat: 32.08, lon: 34.78, accuracy: 12 }]);
  assert.equal(elements.status.textContent, "Alert submitted. Thank you.");
  assert.equal(elements.nolocation.hidden, true);
});

test("blocked location offers retry and a two-tap send without location", async t => {
  const { elements, sent } = runPage(await pageScript(t), { getCurrentPosition: (_, fail) => fail({ code: 1 }) });
  elements.ask.onclick();
  elements.confirm.onclick();
  assert.match(elements.status.textContent, /Location is blocked/);
  assert.equal(elements.confirm.textContent, "Try again");
  assert.equal(elements.confirm.disabled, false);
  assert.equal(elements.nolocation.hidden, false);
  elements.nolocation.onclick();
  assert.deepEqual(sent, []);
  assert.match(elements.nolocation.textContent, /Tap again/);
  elements.nolocation.onclick();
  await new Promise(resolve => setTimeout(resolve));
  assert.deepEqual(sent, [{ denied: true }]);
  assert.equal(elements.status.textContent, "Alert submitted. Thank you.");
});

test("browser without geolocation can only send without location", async t => {
  const { elements } = runPage(await pageScript(t), undefined);
  elements.ask.onclick();
  elements.confirm.onclick();
  assert.match(elements.status.textContent, /cannot share location/);
  assert.equal(elements.confirm.disabled, true);
  assert.equal(elements.nolocation.hidden, false);
});

test("alert without location is flagged as unverified", async t => {
  const { post } = setup(t);
  const publish = t.mock.method(globalThis, "fetch", async () => new Response("accepted"));
  assert.equal((await post()).status, 200);
  const params = new URLSearchParams(await publish.mock.calls[0].arguments[0].text());
  assert.equal(params.get("Subject"), 'SOS (no location): Test <Rider> "A"');
  assert.match(params.get("Message"), /UNVERIFIED/);
  assert.match(params.get("Message"), /192\.0\.2\.1/);
});

test("missing or unknown keys and routes return 404", async t => {
  const { get, post, env, count } = setup(t);
  assert.equal((await get("https://cycling-sos.example/")).status, 404);
  assert.equal((await get(`https://cycling-sos.example/?k=${"a".repeat(32)}`)).status, 404);
  assert.equal((await get(`https://cycling-sos.example/other?k=${key}`)).status, 404);
  assert.equal((await worker.fetch(new Request(url, { method: "PUT" }), env)).status, 405);
  env.STICKER_HASHES = "{}";
  assert.equal((await post()).status, 404);
  assert.equal(count(), undefined);
});

test("validation rejects malformed, oversized and out-of-range bodies before quota", async t => {
  const { post, count } = setup(t);
  for (const invalid of ["[1]", "null", "{", '{"lat":true,"lon":0,"accuracy":5}',
    '{"lat":91,"lon":0,"accuracy":5}', JSON.stringify({ denied: true, pad: "🙂".repeat(300) })]) {
    assert.equal((await post(invalid)).status, 400);
  }
  assert.equal(count(), undefined);
});

test("D1 grants only the allowed slots under concurrent submissions", async t => {
  const { post, count } = setup(t);
  const publish = t.mock.method(globalThis, "fetch", async request => {
    assert.equal(new URL(request.url).hostname, "sns.us-east-1.amazonaws.com");
    const message = new URLSearchParams(await request.text()).get("Message");
    assert.match(message, /192\.0\.2\.1|q=32\.080000,34\.780000/);
    return new Response("accepted");
  });
  const responses = await Promise.all([post(), post('{"lat":32.08,"lon":34.78,"accuracy":12}'), post()]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 200, 429]);
  assert.equal(publish.mock.callCount(), 2);
  assert.equal(count(), 2);
});

test("definite rejection makes the alert retryable and releases only its slot", async t => {
  const { post, count } = setup(t);
  let status = 200;
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));
  assert.equal((await post()).status, 200);
  status = 403;
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await post();
    assert.equal(response.status, 502);
    assert.equal((await response.json()).retryable, true);
    assert.equal(count(), 1);
  }
  status = 200;
  assert.equal((await post()).status, 200);
  assert.equal(count(), 2);
});

test("ambiguous delivery holds its slot and does not offer a retry", async t => {
  const { post, count } = setup(t);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Timed out"); });
  const response = await post();
  assert.equal(response.status, 502);
  assert.equal((await response.json()).retryable, undefined);
  assert.equal(count(), 1);
});

test("CallMeBot can accept an alert when SNS fails and D1 is unavailable", async t => {
  const { post, env } = setup(t);
  env.DB = { prepare() { throw new Error("D1 unavailable"); } };
  env.CALLMEBOT_PHONE = "+12025550123";
  env.CALLMEBOT_API_KEY = "fixture-only";
  const fetch = t.mock.method(globalThis, "fetch", async target => {
    if (target instanceof Request) return new Response(null, { status: 403 });
    assert.equal(target.hostname, "api.callmebot.com");
    assert.equal(target.searchParams.get("phone"), env.CALLMEBOT_PHONE);
    return new Response(null, { status: 200 });
  });
  assert.equal((await post()).status, 200);
  assert.equal(fetch.mock.callCount(), 2);
});

test("SNS publish uses the expected query API payload and SigV4 signature", async () => {
  const request = await snsRequest({
    topicArn, region: "us-east-1", accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
  }, "SOS: Test <Rider>", "Crash + map\n32.08,34.78", new Date("2026-11-30T12:34:56.000Z"));
  const params = new URLSearchParams(await request.text());
  assert.equal(request.method, "POST");
  assert.equal(params.get("TopicArn"), topicArn);
  assert.equal(params.get("Action"), "Publish");
  assert.equal(params.get("Message"), "Crash + map\n32.08,34.78");
  assert.equal(request.headers.get("x-amz-date"), "20261130T123456Z");
  // Reference signature generated with AWS Botocore for this exact request.
  assert.equal(request.headers.get("authorization"),
    "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261130/us-east-1/sns/aws4_request, " +
    "SignedHeaders=content-type;host;x-amz-date, Signature=39a718b8b510dd4ed5580dcd863364821c1feedf003602ce27dfd3dd56f8bdd9");
});
