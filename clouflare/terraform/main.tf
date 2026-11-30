terraform {
  required_version = ">= 1.5"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 6.0" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
  }
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.aws_account_id]
}

resource "aws_sns_topic" "alerts" {
  name = var.name
}

resource "aws_sns_topic_subscription" "email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

resource "aws_iam_user" "publisher" {
  name = "${var.name}-publisher"
}

resource "aws_iam_user_policy" "publish" {
  name = "publish-sos"
  user = aws_iam_user.publisher.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "sns:Publish"
      Resource = aws_sns_topic.alerts.arn
    }]
  })
}

resource "aws_budgets_budget" "guard" {
  name         = var.name
  budget_type  = "COST"
  limit_amount = "1"
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 0.01
    threshold_type             = "ABSOLUTE_VALUE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.owner_email]
  }
}

resource "random_password" "key" {
  for_each = var.stickers
  length   = 32
  special  = false
}

output "sns_topic_arn" {
  value = aws_sns_topic.alerts.arn
}

output "publisher_user" {
  value = aws_iam_user.publisher.name
}

output "sticker_keys" {
  description = "Raw sticker keys used to print the QR codes."
  sensitive   = true
  value       = { for name, key in random_password.key : name => key.result }
}

output "sticker_hashes" {
  description = "SHA-256 lookup for the Worker's STICKER_HASHES secret."
  sensitive   = true
  value       = { for name, key in random_password.key : sha256(key.result) => name }
}
