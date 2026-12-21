variables {
  role_name     = "eval-fn-role"
  account_id    = "111122223333"
  table_arn     = "arn:aws:dynamodb:us-east-1:111122223333:table/eval"
  log_group_arn = "arn:aws:logs:us-east-1:111122223333:log-group:/aws/lambda/eval"
}

# Runs apply so policy documents become known; both resources are overridden,
# so apply never calls AWS.
override_resource {
  target = aws_iam_role.this
  values = {
    id  = "eval-fn-role"
    arn = "arn:aws:iam::111122223333:role/eval-fn-role"
  }
}

override_resource {
  target = aws_iam_role_policy.this
}

run "role_name" {
  command = apply
  assert {
    condition     = aws_iam_role.this.name == var.role_name
    error_message = "role name"
  }
}

run "trust_lambda_only" {
  command = apply
  assert {
    condition = alltrue([
      for s in flatten([jsondecode(aws_iam_role.this.assume_role_policy).Statement]) :
      s.Effect == "Allow"
      && flatten([s.Action]) == ["sts:AssumeRole"]
      && try(flatten([s.Principal.Service]), []) == ["lambda.amazonaws.com"]
      && !can(s.Principal.AWS) && !can(s.Principal.Federated)
    ]) && length(flatten([jsondecode(aws_iam_role.this.assume_role_policy).Statement])) == 1
    error_message = "trust policy must allow only lambda.amazonaws.com sts:AssumeRole in one statement"
  }
}

run "trust_source_account" {
  command = apply
  assert {
    condition = alltrue([
      for s in flatten([jsondecode(aws_iam_role.this.assume_role_policy).Statement]) :
      try(flatten([s.Condition.StringEquals["aws:SourceAccount"]]), []) == [var.account_id]
    ])
    error_message = "trust policy must pin aws:SourceAccount with StringEquals"
  }
}

run "exact_actions" {
  command = apply
  assert {
    condition = (
      toset(flatten([for s in flatten([jsondecode(aws_iam_role_policy.this.policy).Statement]) : flatten([s.Action])]))
      == toset(["dynamodb:GetItem", "dynamodb:PutItem", "logs:CreateLogStream", "logs:PutLogEvents"])
      && alltrue([for s in flatten([jsondecode(aws_iam_role_policy.this.policy).Statement]) :
      s.Effect == "Allow" && !can(s.NotAction) && !can(s.NotResource)])
    )
    error_message = "inline policy must allow exactly the four actions"
  }
}

run "logs_scope" {
  command = apply
  assert {
    condition = alltrue([
      for s in flatten([jsondecode(aws_iam_role_policy.this.policy).Statement]) :
      toset(flatten([s.Resource])) == toset(["${var.log_group_arn}:*"])
      if anytrue([for a in flatten([s.Action]) : startswith(a, "logs:")])
    ])
    error_message = "logs actions must be scoped to the log group streams only"
  }
}

run "table_scope" {
  command = apply
  assert {
    condition = alltrue([
      for s in flatten([jsondecode(aws_iam_role_policy.this.policy).Statement]) :
      toset(flatten([s.Resource])) == toset([var.table_arn])
      if anytrue([for a in flatten([s.Action]) : startswith(a, "dynamodb:")])
    ])
    error_message = "dynamodb actions must be scoped to the table only"
  }
}

run "attached_to_role" {
  command = apply
  assert {
    condition     = aws_iam_role_policy.this.role == aws_iam_role.this.id || aws_iam_role_policy.this.role == aws_iam_role.this.name
    error_message = "inline policy must attach to the role"
  }
}
