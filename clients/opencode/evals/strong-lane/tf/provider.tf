terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

# Fake credentials: grading only plans, it never reaches AWS.
provider "aws" {
  region                      = "us-east-1"
  access_key                  = "AKIAEVALEVALEVALEVAL"
  secret_key                  = "eval"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
  skip_region_validation      = true
}
