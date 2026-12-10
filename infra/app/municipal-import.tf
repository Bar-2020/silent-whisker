# The import of the cities' feeding stations (backend/municipal-import/, docs/SOURCES.md, D-34):
# monthly, once by this deploy and by hand, never through the API. A city's own files are dropped in
# its private bucket, where it also keeps the record of its last run.

locals {
  municipal = jsondecode(file("${path.module}/../../shared/constants/municipal.json"))
}

# Versioned, so an earlier record can be restored.
resource "aws_s3_bucket" "municipal" {
  bucket_prefix = "silent-whisker-municipal-"
}

resource "aws_s3_bucket_public_access_block" "municipal" {
  bucket                  = aws_s3_bucket.municipal.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "municipal" {
  bucket = aws_s3_bucket.municipal.id

  versioning_configuration {
    status = "Enabled"
  }
}

module "municipal_import" {
  source             = "./modules/lambda"
  name               = "municipal-import"
  built_dir          = "${path.module}/../../backend/dist/municipal-import"
  memory_mb          = local.api.lambda.memory_mb
  timeout_seconds    = local.api.municipal_import.timeout_seconds
  log_retention_days = local.api.lambda.log_retention_days
  policy_name        = "municipal-import"

  environment = {
    SPOTS_TABLE         = aws_dynamodb_table.spots.name
    IMPORT_BUCKET       = aws_s3_bucket.municipal.bucket
    GEOCODE_CACHE_TABLE = aws_dynamodb_table.geocode_cache.name
    COUNTERS_TABLE      = aws_dynamodb_table.daily_usage_counters.name
  }

  policy_statements = [
    # Only stations: a station's spot_id is its source's id, a hyphen and a hash, and the ids the
    # app makes (ULIDs) never hold a hyphen, so this job cannot touch a member's spot. It only
    # updates: nothing it does can delete or replace a row.
    {
      Effect   = "Allow"
      Action   = "dynamodb:UpdateItem"
      Resource = aws_dynamodb_table.spots.arn
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["*-*"] }
        "Null"                    = { "dynamodb:LeadingKeys" = "false" }
      }
    },
    {
      Effect = "Allow"
      Action = "s3:GetObject"
      Resource = [
        "${aws_s3_bucket.municipal.arn}/${local.municipal.files_prefix}*",
        "${aws_s3_bucket.municipal.arn}/${local.municipal.baseline_key}",
      ]
    },
    {
      Effect   = "Allow"
      Action   = "s3:PutObject"
      Resource = "${aws_s3_bucket.municipal.arn}/${local.municipal.baseline_key}"
    },
    # So the first run, with no record yet, gets "no such file" and not "access denied".
    {
      Effect   = "Allow"
      Action   = "s3:ListBucket"
      Resource = aws_s3_bucket.municipal.arn
    },
    # The address lookups of an address-only list: the cache, and the one-a-second slots (D-87).
    {
      Effect   = "Allow"
      Action   = ["dynamodb:GetItem", "dynamodb:PutItem"]
      Resource = aws_dynamodb_table.geocode_cache.arn
    },
    {
      Effect   = "Allow"
      Action   = "dynamodb:PutItem"
      Resource = aws_dynamodb_table.daily_usage_counters.arn
    },
  ]
}

# An EventBridge rule, not a Scheduler schedule: it needs no role, only a permission on the
# function (D-140).
resource "aws_cloudwatch_event_rule" "municipal_import" {
  name                = "silent-whisker-municipal-import-monthly"
  schedule_expression = local.api.municipal_import.schedule
}

resource "aws_cloudwatch_event_target" "municipal_import" {
  rule = aws_cloudwatch_event_rule.municipal_import.name
  arn  = module.municipal_import.function.arn
}

resource "aws_lambda_permission" "municipal_import_rule" {
  statement_id  = "AllowTheMonthlyRule"
  action        = "lambda:InvokeFunction"
  function_name = module.municipal_import.function.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.municipal_import.arn
}

# The first load, so the map opens with stations: run once, when this is first deployed. AWS can
# take some seconds to apply a new role's rights; if the run fails for that, run the deploy again.
resource "aws_lambda_invocation" "municipal_first_load" {
  function_name = module.municipal_import.function.function_name
  input         = jsonencode({})

  depends_on = [module.municipal_import, aws_s3_bucket_versioning.municipal]
}

# A source that failed in a run that otherwise finished is only a line in the log (the Errors metric
# below does not see it), so a filter counts that line and its alarm emails the owner (D-144).
resource "aws_cloudwatch_log_metric_filter" "municipal_source_failed" {
  name           = "silent-whisker-municipal-source-failed"
  log_group_name = "/aws/lambda/${module.municipal_import.function.function_name}"
  pattern        = "\"${local.municipal.failed_marker}\""

  metric_transformation {
    name      = "MunicipalSourceFailed"
    namespace = "SilentWhisker"
    value     = "1"
  }

  depends_on = [module.municipal_import]
}

resource "aws_cloudwatch_metric_alarm" "municipal_source_failed" {
  alarm_name          = "silent-whisker-municipal-source-failed"
  namespace           = aws_cloudwatch_log_metric_filter.municipal_source_failed.metric_transformation[0].namespace
  metric_name         = aws_cloudwatch_log_metric_filter.municipal_source_failed.metric_transformation[0].name
  statistic           = "Sum"
  period              = 86400
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.cost_alerts.arn]
}

# A crashed or timed-out run emails the owner through the alert topic (D-52). No data is a good day.
resource "aws_cloudwatch_metric_alarm" "municipal_import_failed" {
  alarm_name          = "silent-whisker-municipal-import-failed"
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = module.municipal_import.function.function_name }
  statistic           = "Sum"
  period              = 86400
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.cost_alerts.arn]
}
