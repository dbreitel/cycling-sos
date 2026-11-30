variable "aws_account_id" {
  description = "Personal AWS account ID. Terraform rejects credentials for any other account."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "Enter the 12-digit personal AWS account ID."
  }
}

variable "region" {
  type    = string
  default = "us-east-1"
}

variable "name" {
  description = "Prefix for the SNS topic, IAM publisher and budget."
  type        = string
  default     = "cycling-sos-cloudflare"

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{0,50}$", var.name))
    error_message = "Use 1 to 51 lowercase letters, digits or hyphens, starting with a letter or digit."
  }
}

variable "alert_email" {
  description = "Recipient who confirms the SNS subscription."
  type        = string
  sensitive   = true
}

variable "owner_email" {
  description = "Recipient of the account-wide AWS Budget notification."
  type        = string
  sensitive   = true
}

variable "stickers" {
  description = "Sticker names. Remove a name to revoke its key."
  type        = set(string)
  default     = ["helmet", "bike"]

  validation {
    condition     = alltrue([for name in var.stickers : can(regex("^[a-z0-9-]{1,20}$", name))])
    error_message = "Sticker names must contain 1 to 20 lowercase letters, digits or hyphens."
  }
}
