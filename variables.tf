variable "region" {
  type    = string
  default = "us-east-1"
}

variable "name" {
  description = "Prefix for all resource names and the SSM parameter path."
  type        = string
  default     = "cycling-sos"
}

variable "rider_name" {
  description = "Shown on the page and in alerts."
  type        = string
}

variable "alert_email" {
  description = "Who receives the SOS email. They must confirm the SNS subscription."
  type        = string
}

variable "owner_email" {
  description = "Receives AWS Budget alerts if the project ever costs money."
  type        = string
}

variable "stickers" {
  description = "One QR code per sticker. Remove a name to revoke it."
  type        = set(string)
  default     = ["helmet", "bike"]

  validation {
    condition     = alltrue([for s in var.stickers : can(regex("^[a-z0-9-]{1,20}$", s))])
    error_message = "Sticker names must be 1-20 chars of a-z, 0-9 or -."
  }
}

variable "max_alerts_per_hour" {
  type    = number
  default = 3
}
