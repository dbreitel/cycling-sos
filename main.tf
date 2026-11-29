terraform {
  required_version = ">= 1.5"
  required_providers {
    aws     = { source = "hashicorp/aws", version = "~> 6.0" }
    random  = { source = "hashicorp/random", version = "~> 3.6" }
    archive = { source = "hashicorp/archive", version = "~> 2.4" }
  }
}

provider "aws" {
  region = var.region
}

data "aws_caller_identity" "me" {}

resource "random_password" "key" {
  for_each = var.stickers
  length   = 32
  special  = false
}

# --- alerts ---

resource "aws_sns_topic" "alerts" {
  name = var.name
}

resource "aws_sns_topic_subscription" "email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

# Provisioned 1/1 stays inside the always-free 25 RCU/WCU; on-demand would bill per request.
resource "aws_dynamodb_table" "rate_limit" {
  name           = "${var.name}-rate-limit"
  billing_mode   = "PROVISIONED"
  read_capacity  = 1
  write_capacity = 1
  hash_key       = "pk"

  attribute {
    name = "pk"
    type = "S"
  }

  ttl {
    attribute_name = "expires_at"
    enabled        = true
  }
}

# --- lambda ---

resource "aws_iam_role" "lambda" {
  name = var.name
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" } }]
  })
}

resource "aws_iam_role_policy" "lambda" {
  role = aws_iam_role.lambda.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "sns:Publish", Resource = aws_sns_topic.alerts.arn },
      { Effect = "Allow", Action = "dynamodb:UpdateItem", Resource = aws_dynamodb_table.rate_limit.arn },
      {
        Effect   = "Allow"
        Action   = "ssm:GetParameters"
        Resource = "arn:aws:ssm:${var.region}:${data.aws_caller_identity.me.account_id}:parameter/${var.name}/*"
      },
      { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.lambda.arn}:*" },
    ]
  })
}

resource "aws_cloudwatch_log_group" "lambda" {
  name              = "/aws/lambda/${var.name}"
  retention_in_days = 14
}

data "archive_file" "lambda" {
  type        = "zip"
  source_file = "${path.module}/handler.py"
  output_path = "${path.module}/build/lambda.zip"
}

resource "aws_lambda_function" "sos" {
  function_name    = var.name
  role             = aws_iam_role.lambda.arn
  runtime          = "python3.13"
  handler          = "handler.lambda_handler"
  architectures    = ["arm64"]
  memory_size      = 128
  timeout          = 20
  filename         = data.archive_file.lambda.output_path
  source_code_hash = data.archive_file.lambda.output_base64sha256

  reserved_concurrent_executions = var.reserved_concurrent_executions

  environment {
    variables = {
      RIDER_NAME          = var.rider_name
      STICKER_HASHES      = jsonencode({ for s, k in random_password.key : sha256(k.result) => s })
      TOPIC_ARN           = aws_sns_topic.alerts.arn
      TABLE_NAME          = aws_dynamodb_table.rate_limit.name
      SSM_PREFIX          = "/${var.name}/"
      MAX_ALERTS_PER_HOUR = tostring(var.max_alerts_per_hour)
    }
  }

  depends_on = [aws_cloudwatch_log_group.lambda]
}

resource "aws_lambda_function_url" "sos" {
  function_name      = aws_lambda_function.sos.function_name
  authorization_type = "NONE"
}

resource "aws_lambda_permission" "url" {
  statement_id           = "public-function-url"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.sos.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

# Required for public Function URLs since Oct 2025; scoped so it only allows invokes through the URL.
resource "aws_lambda_permission" "url_invoke" {
  statement_id             = "public-function-url-invoke"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.sos.function_name
  principal                = "*"
  invoked_via_function_url = true
}

# --- cost notification ---

resource "aws_budgets_budget" "guard" {
  name         = var.name
  budget_type  = "COST"
  limit_amount = "1"
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 1 # percent of $1 = $0.01
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.owner_email]
  }
}

output "sticker_urls" {
  value     = { for s, k in random_password.key : s => "${aws_lambda_function_url.sos.function_url}?k=${k.result}" }
  sensitive = true
}
