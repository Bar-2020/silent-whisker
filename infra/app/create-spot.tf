# POST /api/spots (backend/create-spot/, docs/API.md "Create a spot"): looks the place up, checks the
# name on the spot and writes the spot once. Its role may only read the member, create a spot (never
# change or delete one), count the daily limits and the breaker, use the geocoder's cache and slots,
# and apply the text guardrail. The timeout is the API's own hard limit (D-126).

module "create_spot" {
  source             = "./modules/lambda"
  name               = "create-spot"
  built_dir          = "${path.module}/../../backend/dist/create-spot"
  memory_mb          = local.api.lambda.memory_mb
  timeout_seconds    = local.api.create_spot.timeout_seconds
  log_retention_days = local.api.lambda.log_retention_days
  policy_name        = "spot-create"
  policy_arns        = [aws_iam_policy.text_moderation.arn]

  environment = {
    USERS_TABLE         = aws_dynamodb_table.users.name
    SPOTS_TABLE         = aws_dynamodb_table.spots.name
    COUNTERS_TABLE      = aws_dynamodb_table.daily_usage_counters.name
    GEOCODE_CACHE_TABLE = aws_dynamodb_table.geocode_cache.name
    ALERT_TOPIC_ARN     = aws_sns_topic.cost_alerts.arn
    GUARDRAIL_ID        = aws_bedrock_guardrail.text_moderation.guardrail_id
    GUARDRAIL_VERSION   = aws_bedrock_guardrail_version.text_moderation.version
  }

  policy_statements = [
    {
      Effect   = "Allow"
      Action   = "dynamodb:GetItem"
      Resource = aws_dynamodb_table.users.arn
    },
    {
      Effect   = "Allow"
      Action   = "dynamodb:PutItem"
      Resource = aws_dynamodb_table.spots.arn
    },
    {
      Effect   = "Allow"
      Action   = ["dynamodb:UpdateItem", "dynamodb:PutItem"]
      Resource = aws_dynamodb_table.daily_usage_counters.arn
    },
    {
      Effect   = "Allow"
      Action   = ["dynamodb:GetItem", "dynamodb:PutItem"]
      Resource = aws_dynamodb_table.geocode_cache.arn
    },
    {
      Effect   = "Allow"
      Action   = "sns:Publish"
      Resource = aws_sns_topic.cost_alerts.arn
    },
  ]
}
