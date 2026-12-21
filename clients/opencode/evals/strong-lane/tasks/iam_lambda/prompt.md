Write `main.tf` for OpenTofu with the AWS provider `~> 5.0`. The `terraform` and `provider` blocks already exist in another file, so do not write them.

Declare four string variables: `role_name`, `account_id`, `table_arn`, and `log_group_arn`. `log_group_arn` is a log group ARN without a trailing `:*`.

Create a least-privilege execution role for one Lambda function. Name every resource `this`. Data sources may have any name.

1. `aws_iam_role.this`, named `var.role_name`. Its trust policy has exactly one statement. It allows `sts:AssumeRole` only to the service principal `lambda.amazonaws.com`, and only when `aws:SourceAccount` equals `var.account_id` (use `StringEquals`).
2. One inline policy, `aws_iam_role_policy.this`, attached to that role. It grants exactly these four actions and nothing else:
   - `logs:CreateLogStream` and `logs:PutLogEvents`, only on the log streams of that log group (`"${var.log_group_arn}:*"`)
   - `dynamodb:GetItem` and `dynamodb:PutItem`, only on `var.table_arn`
3. No wildcard actions, no `NotAction` or `NotResource`, and no managed policy attachments.

Reply with the whole file in one ```hcl code block.
