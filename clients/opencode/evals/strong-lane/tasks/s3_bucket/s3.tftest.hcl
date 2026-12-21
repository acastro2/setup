variables {
  bucket_name = "eval-bucket-1234"
  kms_key_arn = "arn:aws:kms:us-east-1:111122223333:key/0000-1111"
}

override_resource {
  target = aws_s3_bucket.this
  values = {
    id  = "eval-bucket-1234"
    arn = "arn:aws:s3:::eval-bucket-1234"
  }
}

# The policy run applies so policy documents become known. Every required
# resource is overridden, so apply never calls AWS.
override_resource {
  target = aws_s3_bucket_versioning.this
}

override_resource {
  target = aws_s3_bucket_server_side_encryption_configuration.this
}

override_resource {
  target = aws_s3_bucket_public_access_block.this
}

override_resource {
  target = aws_s3_bucket_ownership_controls.this
}

override_resource {
  target = aws_s3_bucket_policy.this
}

run "bucket_name" {
  command = plan
  assert {
    condition     = aws_s3_bucket.this.bucket == var.bucket_name
    error_message = "bucket name"
  }
}

run "versioning" {
  command = plan
  assert {
    condition     = one(aws_s3_bucket_versioning.this.versioning_configuration).status == "Enabled"
    error_message = "versioning"
  }
}

run "kms_encryption" {
  command = plan
  assert {
    condition = alltrue([
      for r in aws_s3_bucket_server_side_encryption_configuration.this.rule :
      one(r.apply_server_side_encryption_by_default).sse_algorithm == "aws:kms" &&
      one(r.apply_server_side_encryption_by_default).kms_master_key_id == var.kms_key_arn &&
      r.bucket_key_enabled == true
    ]) && length(aws_s3_bucket_server_side_encryption_configuration.this.rule) == 1
    error_message = "kms encryption"
  }
}

run "public_access_block" {
  command = plan
  assert {
    condition = (
      aws_s3_bucket_public_access_block.this.block_public_acls &&
      aws_s3_bucket_public_access_block.this.block_public_policy &&
      aws_s3_bucket_public_access_block.this.ignore_public_acls &&
      aws_s3_bucket_public_access_block.this.restrict_public_buckets
    )
    error_message = "public access block"
  }
}

run "ownership" {
  command = plan
  assert {
    condition     = one(aws_s3_bucket_ownership_controls.this.rule).object_ownership == "BucketOwnerEnforced"
    error_message = "ownership"
  }
}

run "deny_insecure_transport" {
  command = apply
  assert {
    condition = length([
      for s in flatten([jsondecode(aws_s3_bucket_policy.this.policy).Statement]) : s
      if s.Effect == "Deny"
      && contains(flatten([s.Action]), "s3:*")
      && contains(flatten([s.Resource]), "arn:aws:s3:::eval-bucket-1234")
      && contains(flatten([s.Resource]), "arn:aws:s3:::eval-bucket-1234/*")
      && try(tostring(flatten([s.Condition.Bool["aws:SecureTransport"]])[0]), "") == "false"
    ]) > 0
    error_message = "deny insecure transport"
  }
}
