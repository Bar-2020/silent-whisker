# INFRA-18, INFRA-13, D-126, D-140, R-05

mock_provider "aws" {
  source = "./tests/mocks/aws"
}

mock_provider "archive" {}

run "an_hourly_rule_starts_the_function_and_only_that_rule_may" {
  command = apply

  assert {
    condition     = aws_cloudwatch_event_rule.recheck_spots.schedule_expression == "cron(0 * * * ? *)"
    error_message = "The re-check runs every hour, on the hour (shared/constants/api.json, D-126)."
  }

  assert {
    condition     = aws_cloudwatch_event_target.recheck_spots.arn == module.recheck_spots.function.arn
    error_message = "The rule starts the re-check function."
  }

  assert {
    condition = (
      aws_lambda_permission.recheck_spots_rule.principal == "events.amazonaws.com" &&
      aws_lambda_permission.recheck_spots_rule.source_arn == aws_cloudwatch_event_rule.recheck_spots.arn &&
      aws_lambda_permission.recheck_spots_rule.function_name == module.recheck_spots.function.function_name
    )
    error_message = "Only that rule may invoke the function."
  }

  assert {
    condition = alltrue([
      for key, integration in aws_apigatewayv2_integration.route :
      integration.integration_uri != module.recheck_spots.function.invoke_arn
    ])
    error_message = "No API route may point to the re-check function (D-140, R-22)."
  }
}

run "the_recheck_role_only_reads_waiting_spots_and_updates_a_spot" {
  command = apply

  assert {
    condition = anytrue([
      for s in jsondecode(module.recheck_spots.role_policy.policy).Statement :
      flatten([s.Action]) == ["dynamodb:Query"] && flatten([s.Resource]) == ["${aws_dynamodb_table.spots.arn}/index/spot_status"]
    ])
    error_message = "Spots are found through the spot_status index only."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(module.recheck_spots.role_policy.policy).Statement :
      flatten([s.Action]) == ["dynamodb:UpdateItem"] && flatten([s.Resource]) == [aws_dynamodb_table.spots.arn]
    ])
    error_message = "A spot may be updated, and never put or deleted."
  }

  assert {
    condition = alltrue([
      for s in jsondecode(module.recheck_spots.role_policy.policy).Statement :
      !contains(flatten([s.Resource]), aws_dynamodb_table.users.arn) &&
      !anytrue([for a in flatten([s.Action]) : anytrue([for write in ["Delete", "Batch", "Transact"] : startswith(a, "dynamodb:${write}")])]) &&
      (!contains(flatten([s.Resource]), aws_dynamodb_table.spots.arn) || !contains(flatten([s.Action]), "dynamodb:PutItem"))
    ])
    error_message = "It reads no member, deletes nothing and never creates a spot."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(module.recheck_spots.role_policy.policy).Statement :
      flatten([s.Resource]) == [aws_dynamodb_table.daily_usage_counters.arn] &&
      toset(flatten([s.Action])) == toset(["dynamodb:UpdateItem", "dynamodb:PutItem"])
    ])
    error_message = "The counters: the breaker and its alert marker."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(module.recheck_spots.role_policy.policy).Statement :
      flatten([s.Action]) == ["sns:Publish"] && flatten([s.Resource]) == [aws_sns_topic.cost_alerts.arn]
    ])
    error_message = "It may publish only to the cost alert topic (the breaker's email, D-52)."
  }

  assert {
    condition     = contains([for a in module.recheck_spots.attachments : a.policy_arn], aws_iam_policy.text_moderation.arn)
    error_message = "The role gets the text moderation guardrail's policy, which allows only ApplyGuardrail."
  }

  assert {
    condition = alltrue([
      for s in jsondecode(module.recheck_spots.role_policy.policy).Statement :
      !contains(flatten([s.Resource]), "*") &&
      alltrue([for a in flatten([s.Action]) : a != "*" && !endswith(a, ":*")])
    ])
    error_message = "No wildcard action or resource anywhere in the role (R-01)."
  }
}

run "the_recheck_function_gets_its_settings_and_five_minutes" {
  command = apply

  assert {
    condition = (
      module.recheck_spots.function.environment[0].variables["SPOTS_TABLE"] == aws_dynamodb_table.spots.name &&
      module.recheck_spots.function.environment[0].variables["COUNTERS_TABLE"] == aws_dynamodb_table.daily_usage_counters.name &&
      module.recheck_spots.function.environment[0].variables["ALERT_TOPIC_ARN"] == aws_sns_topic.cost_alerts.arn &&
      module.recheck_spots.function.environment[0].variables["GUARDRAIL_ID"] == aws_bedrock_guardrail.text_moderation.guardrail_id &&
      module.recheck_spots.function.environment[0].variables["GUARDRAIL_VERSION"] == aws_bedrock_guardrail_version.text_moderation.version
    )
    error_message = "The handler reads these five settings (backend/shared/schemas/settings.schema.ts): a missing one fails every run."
  }

  assert {
    condition     = module.recheck_spots.function.timeout == 300
    error_message = "A run takes at most 50 checks of up to 4 seconds each, so it gets 5 minutes."
  }
}

run "a_failed_run_emails_the_owner" {
  command = apply

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.recheck_spots_failed.namespace == "AWS/Lambda" &&
      aws_cloudwatch_metric_alarm.recheck_spots_failed.metric_name == "Errors" &&
      aws_cloudwatch_metric_alarm.recheck_spots_failed.dimensions["FunctionName"] == module.recheck_spots.function.function_name &&
      aws_cloudwatch_metric_alarm.recheck_spots_failed.threshold == 1 &&
      aws_cloudwatch_metric_alarm.recheck_spots_failed.period == 86400 &&
      aws_cloudwatch_metric_alarm.recheck_spots_failed.comparison_operator == "GreaterThanOrEqualToThreshold" &&
      aws_cloudwatch_metric_alarm.recheck_spots_failed.treat_missing_data == "notBreaching"
    )
    error_message = "One error of the re-check function in a day is an alarm; a day without data is not."
  }

  assert {
    condition     = contains(aws_cloudwatch_metric_alarm.recheck_spots_failed.alarm_actions, aws_sns_topic.cost_alerts.arn)
    error_message = "The alarm publishes to the alert topic the owner's email is subscribed to."
  }
}
