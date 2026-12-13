# LIM-08, INFRA-16, R-21, R-22, D-60, D-131, D-143

mock_provider "aws" {
  source = "./tests/mocks/aws"
}

mock_provider "archive" {}

run "the_read_routes_have_the_authorizer_and_their_own_throttle" {
  command = apply

  assert {
    condition = alltrue([
      for key in ["GET /api/spots", "GET /api/spots/{id}", "GET /api/search"] :
      contains(keys(aws_apigatewayv2_route.route), key) &&
      aws_apigatewayv2_route.route[key].authorization_type == "JWT" &&
      aws_apigatewayv2_route.route[key].authorizer_id == aws_apigatewayv2_authorizer.members.id
    ])
    error_message = "The three read routes must be routes of the API with the JWT authorizer (R-22)."
  }

  # The numbers are written out here, not read from api.json, so a changed number is noticed.
  assert {
    condition = anytrue([
      for s in aws_apigatewayv2_stage.default.route_settings :
      s.route_key == "GET /api/spots" && s.throttling_rate_limit == 2 && s.throttling_burst_limit == 10
      ]) && anytrue([
      for s in aws_apigatewayv2_stage.default.route_settings :
      s.route_key == "GET /api/spots/{id}" && s.throttling_rate_limit == 2 && s.throttling_burst_limit == 10
      ]) && anytrue([
      for s in aws_apigatewayv2_stage.default.route_settings :
      s.route_key == "GET /api/search" && s.throttling_rate_limit == 5 && s.throttling_burst_limit == 10
    ])
    error_message = "Map reads are throttled to 2 a second, burst 10; search to 5 a second, burst 10 (API.md)."
  }
}

run "each_read_function_is_the_one_behind_its_route" {
  command = apply

  assert {
    condition = (
      aws_apigatewayv2_integration.route["GET /api/spots"].integration_uri == module.get_spots.function.invoke_arn &&
      aws_apigatewayv2_integration.route["GET /api/spots/{id}"].integration_uri == module.get_spot.function.invoke_arn &&
      aws_apigatewayv2_integration.route["GET /api/search"].integration_uri == module.search_spots.function.invoke_arn
    )
    error_message = "Each read route must start the Lambda of its own name."
  }
}

run "the_read_roles_only_read_and_each_reaches_its_one_way_into_the_spots_table" {
  command = apply

  # Each role: the member lookup, then one way into the spots table.
  assert {
    condition = alltrue([
      for policy in [
        { statements = jsondecode(module.get_spots.role_policy.policy).Statement, action = "dynamodb:Query", resource = "${aws_dynamodb_table.spots.arn}/index/geo_cell" },
        { statements = jsondecode(module.get_spot.role_policy.policy).Statement, action = "dynamodb:GetItem", resource = aws_dynamodb_table.spots.arn },
        { statements = jsondecode(module.search_spots.role_policy.policy).Statement, action = "dynamodb:Query", resource = "${aws_dynamodb_table.spots.arn}/index/spot_status" },
        ] : anytrue([
          for s in policy.statements :
          flatten([s.Action]) == [policy.action] && flatten([s.Resource]) == [policy.resource]
          ]) && anytrue([
          for s in policy.statements :
          flatten([s.Action]) == ["dynamodb:GetItem"] && flatten([s.Resource]) == [aws_dynamodb_table.users.arn]
      ])
    ])
    error_message = "Each read role gets GetItem on users and exactly one way into spots: the map the geo_cell index, the spot the table, search the spot_status index."
  }

  assert {
    condition = alltrue([
      for statements in [
        jsondecode(module.get_spots.role_policy.policy).Statement,
        jsondecode(module.get_spot.role_policy.policy).Statement,
        jsondecode(module.search_spots.role_policy.policy).Statement,
        ] : alltrue([
          for s in statements :
          !contains(flatten([s.Resource]), "*") &&
          alltrue([for a in flatten([s.Action]) : a != "*" && !endswith(a, ":*")]) &&
          !anytrue([for a in flatten([s.Action]) : anytrue([for write in ["Put", "Update", "Delete", "Batch", "Transact"] : startswith(a, "dynamodb:${write}")])])
          if !anytrue([for a in flatten([s.Action]) : startswith(a, "logs:")])
      ])
    ])
    error_message = "No read role may write or delete, and none may name every action or every resource (INFRA-16)."
  }
}

run "the_read_functions_get_their_two_tables_by_name" {
  command = apply

  assert {
    condition = alltrue([
      for fn in [module.get_spots.function, module.get_spot.function, module.search_spots.function] :
      fn.environment[0].variables["USERS_TABLE"] == aws_dynamodb_table.users.name &&
      fn.environment[0].variables["SPOTS_TABLE"] == aws_dynamodb_table.spots.name
    ])
    error_message = "Every read function reads USERS_TABLE and SPOTS_TABLE from its environment (backend/shared/schemas/settings.schema.ts)."
  }
}
