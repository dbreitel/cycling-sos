# cycling-sos

A QR sticker for your bike or helmet. If you crash, a bystander scans it, taps **Notify family**, and your contact gets an email and a WhatsApp message with a map link to where you are.

Targets $0 a month within AWS Always Free allowances. Public Function URL traffic can incur charges on a paid account if AWS usage exceeds those allowances.

> **This is not an emergency service.** It only works if someone finds you, scans the sticker and has mobile data. Use it alongside crash detection on your phone or bike computer, not instead of it.

## How it works

```
QR sticker -> Lambda Function URL (GET: page) -> bystander taps twice -> browser location
           -> Lambda (POST) -> rate limit (DynamoDB) -> SNS email + CallMeBot WhatsApp
```

- Each sticker has its own secret key in the URL. A wrong or missing key returns 404.
- By default both stickers share an hourly limit of three alert submissions. Confirmed failures release their slots. If DynamoDB is unavailable, the app still tries to send the alert.
- The page asks for the bystander's location. If location is blocked or unavailable, it explains how to allow it and offers **Try again**. A small **Send without location** link (two taps) is still there, so a real alert is never blocked. That alert arrives with the subject `SOS (no location): <name>`, is marked UNVERIFIED and includes the bystander's IP address.
- The app attempts both delivery channels. If either provider accepts the submission, the bystander sees "Alert submitted". Confirm receipt during setup by checking the recipient's inbox and WhatsApp, if configured.

## Deployment options

- **AWS (this directory).** Lambda Function URL, DynamoDB and SNS. The setup steps below cover this option.
- **Cloudflare (`clouflare/`).** For deployment on Cloudflare. A Worker on a `workers.dev` address serves the page, D1 holds the hourly quota, and email still goes through Amazon SNS. It has its own Terraform state, sticker keys and tests. See [`clouflare/README.md`](clouflare/README.md).

Use one option. Each one prints different sticker URLs.

## Prerequisites

- An AWS account and the AWS CLI configured
- Terraform >= 1.5, Python 3, `qrencode` (`brew install qrencode`)

## Setup

1. **Configure**
   ```sh
   cp terraform.tfvars.example terraform.tfvars   # edit: your name, contact email, your email
   ```
   Use plain ASCII letters for `rider_name` (no accents or non-Latin script). SNS rejects a non-ASCII email subject, so every email alert would fail.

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
   make qr     # writes qr/<sticker>.png and qr/print.html (5 cm labeled stickers; open in a browser and print at 100% scale)
   ```

5. **Test end to end.** Warn your contact first, then scan each sticker and send an alert. Check that the email has the map link. Then scan again and block location for the page: it should offer **Try again** and a small **Send without location** link that needs two taps. Send it and check that the email subject is `SOS (no location): <name>` and the body is marked UNVERIFIED.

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

## AWS costs

Lambda counts public Function URL invocations, including requests with invalid sticker keys. The account-wide AWS Budget notifies `owner_email` after reported monthly spend exceeds $0.01. Billing updates can arrive after charges accrue.

To cap concurrent invocations, set `reserved_concurrent_executions` in `terraform.tfvars`. For example, `1` allows one invocation at a time and up to ten requests per second. Lambda can return `429` to bystanders when the limit is reached. AWS requires enough regional quota to leave 100 concurrency slots unreserved, so leave the setting unset if your account has a lower quota. Sustained traffic can still exceed the monthly free request allowance.

Setting `reserved_concurrent_executions = 0` and applying the change pauses all invocations, including real scans and alerts. Remove the setting or restore a positive limit to resume.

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
