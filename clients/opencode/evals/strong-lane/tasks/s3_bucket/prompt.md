Write `main.tf` for OpenTofu with the AWS provider `~> 5.0`. The `terraform` and `provider` blocks already exist in another file, so do not write them.

Declare two string variables, `bucket_name` and `kms_key_arn`. Then create a hardened private S3 bucket. Name every resource `this`.

1. `aws_s3_bucket.this`, named `var.bucket_name`.
2. Versioning enabled (`aws_s3_bucket_versioning`).
3. Default encryption with `aws:kms`, using `var.kms_key_arn`, with the bucket key enabled (`aws_s3_bucket_server_side_encryption_configuration`).
4. All four public access block settings set to true (`aws_s3_bucket_public_access_block`).
5. Object ownership `BucketOwnerEnforced` (`aws_s3_bucket_ownership_controls`).
6. A bucket policy (`aws_s3_bucket_policy`) with a statement that denies `s3:*` to everyone when `aws:SecureTransport` is `false`. It must cover both the bucket ARN and every object in it.

Reply with the whole file in one ```hcl code block.
