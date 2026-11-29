# cycling-sos

A QR sticker for your bike or helmet. If you crash, a bystander scans it, taps **Notify family**, and your contact gets an email and a WhatsApp message with a map link to where you are.

Runs on AWS always-free services: about $0 a month.

> **This is not an emergency service.** It only works if someone finds you, scans the sticker and has mobile data. Use it alongside crash detection on your phone or bike computer, not instead of it.

## How it works

```
QR sticker -> Lambda Function URL (GET: page) -> bystander taps twice -> browser location
           -> Lambda (POST) -> rate limit (DynamoDB) -> SNS email + CallMeBot WhatsApp
```

- Each sticker has its own secret key in the URL. A wrong or missing key returns 404.
- Max 3 alerts per hour (configurable), so a prank can't flood your contact.
- If the bystander refuses location sharing, the alert still goes out, with their IP address instead.
- The email and the WhatsApp message are independent. If either one is delivered, the bystander sees "Family notified".

## Prerequisites

- An AWS account and the AWS CLI configured
- Terraform >= 1.5, Python 3, `qrencode` (`brew install qrencode`)

## Setup

1. **Configure**
   ```sh
   cp terraform.tfvars.example terraform.tfvars   # edit: your name, contact email, your email
   ```

2. **Deploy**
   ```sh
   terraform init
   terraform apply
   ```
   Your contact gets an "AWS Notification - Subscription Confirmation" email. **They must click Confirm**, or no email alerts will arrive.

3. **WhatsApp (optional, but recommended)**

   Your contact registers with [CallMeBot](https://www.callmebot.com/blog/free-api-whatsapp-messages/) by sending the activation message from their phone, and gets back an API key. Then store their number and key in SSM:
   ```sh
   aws ssm put-parameter --region us-east-1 --type SecureString --name /cycling-sos/callmebot_phone  --value '+972500000000'
   aws ssm put-parameter --region us-east-1 --type SecureString --name /cycling-sos/callmebot_apikey --value 'THEIR_KEY'
   ```
   CallMeBot is a free, unofficial third-party service with no SLA, and it sees the alert text (including your location). Email is the primary channel.

4. **Print the stickers**
   ```sh
   make qr     # writes qr/<sticker>.png
   ```

5. **Test end to end.** Warn your contact first, then scan each sticker and send an alert. Also test once with location denied.

## Managing stickers

Stickers are listed in `terraform.tfvars`:

```hcl
stickers = ["helmet", "bike"]
```

| Task | Command |
|---|---|
| Add a sticker | Add its name to the list, then `terraform apply && make qr` |
| Revoke a sticker | Remove its name from the list, then `terraform apply` |
| Rotate a key (for example, a photo of the sticker leaked) | `terraform apply -replace='random_password.key["bike"]'`, then `make qr` |
| Show the URLs | `terraform output -json sticker_urls` |

## Security notes

- `terraform.tfstate`, `terraform.tfvars` and `qr/` contain your contact's email and the sticker keys. They are gitignored. Back up the state somewhere encrypted.
- The Lambda stores only SHA-256 hashes of the sticker keys.
- Responses send `X-Robots-Tag: noindex`, `Referrer-Policy: no-referrer` and a strict CSP.
- The CallMeBot API key is never logged.
- The AWS Budget alert emails `owner_email` if your **whole account** spends more than $0.01 in a month.

## Remote state (optional)

State is local by default. To use S3 or HCP Terraform, add a `backend` or `cloud` block to `main.tf` and run `terraform init -migrate-state`.

## Tests

```sh
make test   # unit tests, no AWS needed
make e2e    # full stack on a local AWS Emulator
```

### End-to-end test

`make e2e` deploys a throwaway copy of the stack to [AWS Emulator](https://github.com/aws/aws-emulator), runs requests against the Function URL (bad key, page headers, payload validation, alerts, rate limit, log hygiene), then destroys it. It refuses to run unless the account is the emulator's `000000000000`, and it never touches your real state or `terraform.tfvars`.

Start the emulator first. On macOS, build the image from the [user guide](https://docs.aws.amazon.com/emulator/latest/userguide/), then run:

```sh
mkdir -p ~/.aws/emulator/9297
docker run -d --rm --name aws-emulator --cap-drop ALL --security-opt no-new-privileges --read-only \
  -e EMULATOR_TELEMETRY=off -p 127.0.0.1:9297:9297 \
  -v "$HOME/.aws/emulator/9297:/home/emulator/.aws/emulator/9297" aws-emulator
make e2e
docker stop aws-emulator
```

The emulator doesn't deliver email or enforce IAM, so test those once on real AWS.

## License

MIT
