terraform {
  required_version = ">= 1.5.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
    # Variable validation uses Terraform's built-in regex()/can() — no extra
    # provider is needed (and there is no "hashicorp/var" provider to install).
  }
}
