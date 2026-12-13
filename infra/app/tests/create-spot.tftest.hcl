# LIM-09, INFRA-17, R-21, R-22, R-01, D-60, D-126

mock_provider "aws" {
  source = "./tests/mocks/aws"
}

mock_provider "archive" {}

run "the_new_spot_route_has_the_authorizer_and_the_write_throttle" {
  command = apply

  assert {
    condition = (
      contains(keys(aws_apigatewayv2_route.route), "POST /api/spots") &&
      aws_apigatewayv2_route.route["POST /api/spots"].authorization_type == "JWT" &&
      aws_apigatewayv2_route.route["POST /api/spots"].authorizer_id == aws_apigatewayv2_authorizer.members.id
    )
    error_message = "POST /api/spots must be a route of the API with the JWT authorizer (R-22)."
  }

  # The numbers are written out here, not read from api.json, so a changed number is noticed.
  assert {
    condition = anytrue([
      for s in aws_apigatewayv2_stage.default.route_settings :
      s.route_key == "POST /api/spots" && s.throttling_rate_limit == 1 && s.throttling_burst_limit == 2
    ])
    error_message = "POST /api/spots is throttled to 1 a second, burst 2, the throttle of every write (API.md)."
  }

  assert {
    condition     = aws_apigatewayv2_integration.route["POST /api/spots"].integration_uri == module.create_spot.function.invoke_arn
    error_message = "The route must start the create-spot Lambda."
  }
}

run "the_new_spot_role_reaches_only_what_creating_a_spot_needs" {
  command = apply

  assert {
    condition = anytrue([
      for s in jsondecode(module.create_spot.role_policy.policy).Statement :
      flatten([s.Action]) == ["dynamodb:GetItem"] && flatten([s.Resource]) == [aws_dynamodb_table.users.arn]
    ])
    error_message = "The members table: read only."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(module.create_spot.role_policy.policy).Statement :
      flatten([s.Action]) == ["dynamodb:PutItem"] && flatten([s.Resource]) == [aws_dynamodb_table.spots.arn]
    ])
    error_message = "The spots table: create a spot only."
  }

  assert {
    condition = alltrue([
      for s in jsondecode(module.create_spot.role_policy.policy).Statement :
      !contains(flatten([s.Resource]), aws_dynamodb_table.spots.arn) ||
      !anytrue([for a in flatten([s.Action]) : anytrue([for write in ["Update", "Delete", "Batch", "Transact"] : startswith(a, "dynamodb:${write}")])])
    ])
    error_message = "The role may never update or delete a spot."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(module.create_spot.role_policy.policy).Statement :
      flatten([s.Resource]) == [aws_dynamodb_table.daily_usage_counters.arn] &&
      toset(flatten([s.Action])) == toset(["dynamodb:UpdateItem", "dynamodb:PutItem"])
    ])
    error_message = "The counters: the daily limits, the breaker and the geocoder's slots."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(module.create_spot.role_policy.policy).Statement :
      flatten([s.Resource]) == [aws_dynamodb_table.geocode_cache.arn] &&
      toset(flatten([s.Action])) == toset(["dynamodb:GetItem", "dynamodb:PutItem"])
    ])
    error_message = "The geocoder's cache: read and write."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(module.create_spot.role_policy.policy).Statement :
      flatten([s.Action]) == ["sns:Publish"] && flatten([s.Resource]) == [aws_sns_topic.cost_alerts.arn]
    ])
    error_message = "It may publish only to the cost alert topic (the breaker's email, D-52)."
  }

  assert {
    condition     = contains([for a in module.create_spot.attachments : a.policy_arn], aws_iam_policy.text_moderation.arn)
    error_message = "The role gets the text moderation guardrail's policy, which allows only ApplyGuardrail."
  }

  assert {
    condition = alltrue([
      for s in jsondecode(module.create_spot.role_policy.policy).Statement :
      !contains(flatten([s.Resource]), "*") &&
      alltrue([for a in flatten([s.Action]) : a != "*" && !endswith(a, ":*")])
    ])
    error_message = "No wildcard action or resource anywhere in the role (R-01)."
  }
}

run "the_new_spot_function_gets_its_settings_and_the_apis_whole_time" {
  command = apply

  assert {
    condition = (
      module.create_spot.function.environment[0].variables["USERS_TABLE"] == aws_dynamodb_table.users.name &&
      module.create_spot.function.environment[0].variables["SPOTS_TABLE"] == aws_dynamodb_table.spots.name &&
      module.create_spot.function.environment[0].variables["COUNTERS_TABLE"] == aws_dynamodb_table.daily_usage_counters.name &&
      module.create_spot.function.environment[0].variables["GEOCODE_CACHE_TABLE"] == aws_dynamodb_table.geocode_cache.name &&
      module.create_spot.function.environment[0].variables["ALERT_TOPIC_ARN"] == aws_sns_topic.cost_alerts.arn &&
      module.create_spot.function.environment[0].variables["GUARDRAIL_ID"] == aws_bedrock_guardrail.text_moderation.guardrail_id &&
      module.create_spot.function.environment[0].variables["GUARDRAIL_VERSION"] == aws_bedrock_guardrail_version.text_moderation.version
    )
    error_message = "The handler reads these seven settings (backend/shared/schemas/settings.schema.ts): a missing one fails every request."
  }

  # 30 seconds is the API's hard limit and the name check has 28 of them (D-126).
  assert {
    condition     = module.create_spot.function.timeout == 30
    error_message = "The function gets the API's whole 30 seconds, so the 28 second limit of the name check can finish its answer."
  }
}
