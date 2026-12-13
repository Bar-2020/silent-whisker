# The hourly re-check of spots whose name check could not finish (backend/recheck-spots/, D-126):
# started by an EventBridge rule (D-140), never through the API (INFRA-13). Its role reads the
# waiting spots from the `spot_status` index and updates a spot; it creates and deletes nothing, and
# reads no member, because no member calls it.

module "recheck_spots" {
  source             = "./modules/lambda"
  name               = "recheck-spots"
  built_dir          = "${path.module}/../../backend/dist/recheck-spots"
  memory_mb          = local.api.lambda.memory_mb
  timeout_seconds    = local.api.recheck_spots.timeout_seconds
  log_retention_days = local.api.lambda.log_retention_days
  policy_name        = "spot-recheck"
  policy_arns        = [aws_iam_policy.text_moderation.arn]

  environment = {
    SPOTS_TABLE       = aws_dynamodb_table.spots.name
    COUNTERS_TABLE    = aws_dynamodb_table.daily_usage_counters.name
    ALERT_TOPIC_ARN   = aws_sns_topic.cost_alerts.arn
    GUARDRAIL_ID      = aws_bedrock_guardrail.text_moderation.guardrail_id
    GUARDRAIL_VERSION = aws_bedrock_guardrail_version.text_moderation.version
  }

  policy_statements = [
    {
      Effect   = "Allow"
      Action   = "dynamodb:Query"
      Resource = "${aws_dynamodb_table.spots.arn}/index/spot_status"
    },
    {
      Effect   = "Allow"
      Action   = "dynamodb:UpdateItem"
      Resource = aws_dynamodb_table.spots.arn
    },
    {
      Effect   = "Allow"
      Action   = ["dynamodb:UpdateItem", "dynamodb:PutItem"]
      Resource = aws_dynamodb_table.daily_usage_counters.arn
    },
    {
      Effect   = "Allow"
      Action   = "sns:Publish"
      Resource = aws_sns_topic.cost_alerts.arn
    },
  ]
}

# An EventBridge rule, not a Scheduler schedule: no role of its own, only a permission on the function (D-140).
resource "aws_cloudwatch_event_rule" "recheck_spots" {
  name                = "silent-whisker-recheck-spots-hourly"
  schedule_expression = local.api.recheck_spots.schedule
}

resource "aws_cloudwatch_event_target" "recheck_spots" {
  rule = aws_cloudwatch_event_rule.recheck_spots.name
  arn  = module.recheck_spots.function.arn
}

resource "aws_lambda_permission" "recheck_spots_rule" {
  statement_id  = "AllowTheHourlyRule"
  action        = "lambda:InvokeFunction"
  function_name = module.recheck_spots.function.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.recheck_spots.arn
}

# One failed run in a day emails the owner through the alert topic (D-52). A run that stops because
# the check could not run is not a failure.
resource "aws_cloudwatch_metric_alarm" "recheck_spots_failed" {
  alarm_name          = "silent-whisker-recheck-spots-failed"
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = module.recheck_spots.function.function_name }
  statistic           = "Sum"
  period              = 86400
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.cost_alerts.arn]
}
