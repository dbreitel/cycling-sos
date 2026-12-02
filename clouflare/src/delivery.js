import { bytes, hex, hmac, sha256 } from "./crypto.js";

function deliveryResult(response) {
  if (response.ok) return true;
  // A server error or timeout can follow an accepted submission.
  return response.status >= 400 && response.status < 500 && response.status !== 408 ? false : null;
}

export async function snsRequest({ topicArn, accessKeyId, secretAccessKey, region }, subject, message, now) {
  const host = `sns.${region}.amazonaws.com`;
  const timestamp = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = timestamp.slice(0, 8);
  const scope = `${day}/${region}/sns/aws4_request`;
  const contentType = "application/x-www-form-urlencoded";
  const cleanSubject = Array.from(subject.replace(/[\x00-\x1f\x7f]/g, " ")).slice(0, 99).join("");
  const body = new URLSearchParams({ Action: "Publish", Version: "2010-03-31", TopicArn: topicArn, Subject: cleanSubject, Message: message }).toString();
  const signedHeaders = "content-type;host;x-amz-date";
  const canonicalHeaders = `content-type:${contentType}\nhost:${host}\nx-amz-date:${timestamp}\n`;
  const canonicalRequest = ["POST", "/", "", canonicalHeaders, signedHeaders, hex(await sha256(body))].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", timestamp, scope, hex(await sha256(canonicalRequest))].join("\n");
  const dateKey = await hmac(bytes(`AWS4${secretAccessKey}`), day);
  const regionKey = await hmac(dateKey, region);
  const serviceKey = await hmac(regionKey, "sns");
  const signingKey = await hmac(serviceKey, "aws4_request");
  const signature = hex(await hmac(signingKey, stringToSign));
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return new Request(`https://${host}/`, {
    method: "POST",
    headers: { "content-type": contentType, "x-amz-date": timestamp, authorization },
    body,
    redirect: "error",
  });
}

export async function sendEmail(env, subject, message, now) {
  const topicArn = env.SNS_TOPIC_ARN;
  const region = /^arn:aws:sns:([a-z]{2}(?:-[a-z0-9]+)+-\d+):\d{12}:[\w-]+$/.exec(topicArn)?.[1];
  if (!region || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) return false;

  let request;
  try {
    request = await snsRequest({
      topicArn, region, accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    }, subject, message, now);
  } catch {
    return false;
  }
  try {
    const response = await fetch(request, { signal: AbortSignal.timeout(5000) });
    const result = deliveryResult(response);
    await response.body?.cancel().catch(() => {});
    return result;
  } catch {
    return null;
  }
}

export async function sendWhatsApp(env, message) {
  if (!env.CALLMEBOT_PHONE || !env.CALLMEBOT_API_KEY) return false;
  const url = new URL("https://api.callmebot.com/whatsapp.php");
  url.search = new URLSearchParams({ phone: env.CALLMEBOT_PHONE, apikey: env.CALLMEBOT_API_KEY, text: message });
  try {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5000) });
    const result = deliveryResult(response);
    await response.body?.cancel().catch(() => {});
    return result;
  } catch {
    return null;
  }
}
