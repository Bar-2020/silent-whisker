# The three read routes of the spots (backend/get-spots, get-spot and search-spots, docs/API.md):
# each its own Lambda, so each role reaches only the one way into the table that it uses. No role
# here may write or delete (INFRA-16).

locals {
  spot_read_environment = {
    USERS_TABLE = aws_dynamodb_table.users.name
    SPOTS_TABLE = aws_dynamodb_table.spots.name
  }

  # Every read first looks up the member (a deleted account is refused, D-109, and the terms and the admin flag are on the row).
  spot_read_member_statement = {
    Effect   = "Allow"
    Action   = "dynamodb:GetItem"
    Resource = aws_dynamodb_table.users.arn
  }
}

# The map: one query of the `geo_cell` index for each cell of the box (D-121).
module "get_spots" {
  source             = "./modules/lambda"
  name               = "get-spots"
  built_dir          = "${path.module}/../../backend/dist/get-spots"
  memory_mb          = local.api.lambda.memory_mb
  timeout_seconds    = local.api.lambda.timeout_seconds
  log_retention_days = local.api.lambda.log_retention_days
  environment        = local.spot_read_environment
  policy_name        = "map-read"

  policy_statements = [
    local.spot_read_member_statement,
    {
      Effect   = "Allow"
      Action   = "dynamodb:Query"
      Resource = "${aws_dynamodb_table.spots.arn}/index/geo_cell"
    },
  ]
}

# One spot by its id.
module "get_spot" {
  source             = "./modules/lambda"
  name               = "get-spot"
  built_dir          = "${path.module}/../../backend/dist/get-spot"
  memory_mb          = local.api.lambda.memory_mb
  timeout_seconds    = local.api.lambda.timeout_seconds
  log_retention_days = local.api.lambda.log_retention_days
  environment        = local.spot_read_environment
  policy_name        = "spot-read"

  policy_statements = [
    local.spot_read_member_statement,
    {
      Effect   = "Allow"
      Action   = "dynamodb:GetItem"
      Resource = aws_dynamodb_table.spots.arn
    },
  ]
}

# Search: the list of approved spots, from the `spot_status` index, kept in memory (D-127, D-143).
module "search_spots" {
  source             = "./modules/lambda"
  name               = "search-spots"
  built_dir          = "${path.module}/../../backend/dist/search-spots"
  memory_mb          = local.api.lambda.memory_mb
  timeout_seconds    = local.api.lambda.timeout_seconds
  log_retention_days = local.api.lambda.log_retention_days
  environment        = local.spot_read_environment
  policy_name        = "search-read"

  policy_statements = [
    local.spot_read_member_statement,
    {
      Effect   = "Allow"
      Action   = "dynamodb:Query"
      Resource = "${aws_dynamodb_table.spots.arn}/index/spot_status"
    },
  ]
}
