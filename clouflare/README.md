# Cycling SOS on Cloudflare

A bystander scans a QR sticker, taps twice to confirm, and is asked to share browser location. If location is blocked, the page offers a retry and a two-tap "Send without location" link; that alert is marked UNVERIFIED. A Worker serves the page and submits the alert to Amazon SNS for email. CallMeBot is an optional WhatsApp fallback. D1 stores the shared hourly quota. The browser reports provider acceptance as “Alert submitted.”

The public HTTPS address is `https://cycling-sos.<your-subdomain>.workers.dev`. You can use it without registering a domain. SNS sends to a confirmed email subscription. The Cloudflare version has its own AWS Terraform state and sticker keys.

## Requirements

- A Cloudflare account on Workers Free, with a `workers.dev` subdomain configured in **Workers & Pages**.
- A personal AWS account and an AWS CLI profile with permission to provision SNS, IAM and AWS Budgets. The publisher identity created below has permission only to publish to the SOS topic.
- Node.js 22.13 or newer, npm, Terraform 1.5 or newer, AWS CLI and `qrencode` (on macOS, `brew install qrencode`).
- A contact who can open and confirm the SNS subscription email.

Keep the printed URL private where possible. Possession of the QR link authorizes alert submissions. Treat the Terraform state, generated PNGs and credential files as private.

## 1. Test locally

Run the commands from the Cloudflare project directory.

```sh
cd clouflare
npm ci
npm test
npm run check
```

To try the page in a browser, create the local fixture and initialize the local D1 database.

```sh
cp .dev.vars.example .dev.vars
npx wrangler d1 migrations apply DB --local
npm run dev
```

Open [the local QR page](http://127.0.0.1:8787/?k=0123456789ABCDEFGHIJKLMNOPQRSTUV). Without delivery credentials the Worker returns a retryable failure and releases the slot. Use only the sample key and dummy settings in local testing. `npm test` covers successful and failed deliveries with simulated providers, including the quota and the SNS signing code.

## 2. Create the AWS email resources

Create `terraform/terraform.tfvars` from the example and enter your personal AWS account ID, your contact’s email, your budget email, and the sticker names you want. Keep the default resource name if the original AWS stack already uses `cycling-sos`.

```sh
cp terraform/terraform.tfvars.example terraform/terraform.tfvars
export AWS_PROFILE=your-personal-profile
aws sts get-caller-identity --query Account --output text
terraform -chdir=terraform init
terraform -chdir=terraform plan
```

Check that the account ID matches `aws_account_id` and that the plan creates only the SNS topic and subscription, the publisher user and policy, the budget, and the sticker keys. Review the plan before applying it.

```sh
terraform -chdir=terraform apply
terraform -chdir=terraform output -raw sns_topic_arn
terraform -chdir=terraform output -raw publisher_user
```

Ask your contact to confirm the SNS subscription. In the AWS console, open **IAM > Users**, select the publisher user shown by Terraform, and create an access key under **Security credentials** for an application running outside AWS. Save the access key ID and secret when AWS shows them. This key is separate from your personal CLI credentials and is created outside Terraform so the secret stays out of its state. The recipient is set by the SNS subscription and cannot be changed through the public Worker request.

## 3. Create the Cloudflare database

Authenticate Wrangler and verify that it shows your intended Cloudflare account. If you manage several accounts, set the Wrangler `account_id` in `wrangler.toml` to the target account ID before creating the database.

```sh
npx wrangler login
npx wrangler whoami
npx wrangler d1 create cycling-sos-quota
```

Copy the database ID from the command output into `database_id` in `wrangler.toml`, replacing the zero UUID. Leave the binding name as `DB`. Apply the schema to that database.

```sh
npx wrangler d1 migrations apply DB --remote
```

## 4. Upload secrets and deploy

Create the production secrets file from the example. Run the copy once and use an editor to set `RIDER_NAME`, `SNS_TOPIC_ARN`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. Use plain ASCII letters for `RIDER_NAME` (no accents or non-Latin script). SNS rejects a non-ASCII email subject, so every email alert would fail. For optional WhatsApp delivery, set both `CALLMEBOT_PHONE` and `CALLMEBOT_API_KEY` after the recipient completes CallMeBot activation. The production file is ignored. Keep it owner-readable and keep the personal Terraform profile separate from the publisher key.

```sh
(umask 077 && cp .env.production.example .env.production && chmod 600 .env.production)
```

Append the hash map once. The command sends hashes to the file and leaves the raw keys in local Terraform state.

```sh
sticker_hashes=$(terraform -chdir=terraform output -json sticker_hashes) &&
  printf "STICKER_HASHES='%s'\n" "$sticker_hashes" >> .env.production
unset sticker_hashes
npx wrangler deploy --secrets-file .env.production
```

Use the HTTPS URL printed by Wrangler. Keep the Worker name and the account’s `workers.dev` subdomain stable after printing stickers.

## 5. Verify delivery and print

Generate one PNG per active sticker, plus `qr/print.html`, a print sheet of 5 cm stickers labeled "SCAN IN CASE OF ACCIDENT". Open it in a browser and print at 100% scale. The QR script reads raw keys directly from Terraform and passes the URL to `qrencode` through stdin.

```sh
npm run qr -- https://cycling-sos.your-subdomain.workers.dev
```

1. Open the Worker URL without a sticker key and check for a 404.
2. Warn your contact, scan a generated QR with your phone, and submit one test alert. Check the recipient’s inbox and, if configured, WhatsApp. Confirm the coordinates and map link match the test location.
3. Scan again and deny location. The page should offer **Try again** and a small **Send without location** link that needs two taps. Send it and verify the alert arrives with the subject `SOS (no location): <name>` and the UNVERIFIED line. The page discloses that the alert includes the scanner’s IP in this case.
4. Print the PNGs after both tests. If you hit the hourly quota during setup, the next bucket begins at the top of the UTC hour. Treat retained copies of replaced or revoked PNGs as obsolete.

## Maintenance

- **Change the rider name or delivery settings.** Update the appropriate Worker secret with `npx wrangler secret put NAME` and enter its value at the prompt. Update any retained local production secrets file before reusing it. To disable WhatsApp, remove both CallMeBot secrets from the Worker and remove their entries from the local file.
- **Add, revoke or rotate a sticker.** Edit `stickers` in Terraform, or run a plan with `-replace='random_password.key["bike"]'` for one sticker. Apply the reviewed plan, then run `terraform -chdir=terraform output -json sticker_hashes | npx wrangler secret put STICKER_HASHES`. Update the `STICKER_HASHES` line in any retained production file before redeploying with it. Regenerate PNGs for added or rotated stickers. Revoked links return 404 after the Worker secret is updated.
- **Rotate the AWS publisher key.** Create a second key for the same IAM user, update both AWS credentials together using `wrangler deploy --secrets-file .env.production`, verify inbox receipt, and deactivate then delete the old key.
- **Submission failed.** A definite failure offers a retry. When the outcome is uncertain, call emergency services and account for the possibility an alert was already accepted. If email does not arrive, check the subscription is confirmed, then check the topic ARN, the publisher credentials and the inbox’s spam folder. For repeated 429 responses, check the Worker and D1 account limits and the app’s hourly quota.
- **Worker configuration changed.** Use `npm run check` to check the bundle locally before deploying. Run the D1 migration command remotely first when adding a migration. Avoid tailing or recording live request URLs because they include sticker keys.

## Cost and availability

- Workers Free allows 100,000 requests per account per day. Once Cloudflare rejects Worker requests at the free limit, the QR endpoint can become unavailable until the daily reset. D1 has its own free allowances. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/)
- SNS Always Free includes 1 million publishes and 1,000 email deliveries per month. With one contact, a normal alert uses one publish and one delivery. The allowances are account-wide, and usage above them on a paid account can cost money. The Terraform budget emails the owner after reported account spend exceeds $0.01. [AWS Free Tier](https://aws.amazon.com/free/application-integration/), [AWS Budgets](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html)
- The app’s default shared quota is three submissions per UTC hour. If D1 is unavailable, the Worker still attempts delivery. CallMeBot is an optional service and receives the alert text when enabled. [CallMeBot setup](https://www.callmebot.com/blog/free-api-whatsapp-messages/)

Use Cycling SOS alongside regular emergency procedures. During a serious incident, call emergency services first.
