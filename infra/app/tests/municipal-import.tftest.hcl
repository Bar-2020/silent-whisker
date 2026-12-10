mock_provider "aws" {
  source = "./tests/mocks/aws"
}

mock_provider "archive" {}

# INFRA-15, INFRA-13, D-51, D-140: the municipal import.

run "the_bucket_is_private_and_versioned" {
  command = apply

  assert {
    condition = (
      aws_s3_bucket_public_access_block.municipal.block_public_acls &&
      aws_s3_bucket_public_access_block.municipal.block_public_policy &&
      aws_s3_bucket_public_access_block.municipal.ignore_public_acls &&
      aws_s3_bucket_public_access_block.municipal.restrict_public_buckets
    )
    error_message = "The import's bucket blocks every kind of public access."
  }

  assert {
    condition     = aws_s3_bucket_versioning.municipal.versioning_configuration[0].status == "Enabled"
    error_message = "The bucket is versioned, so an earlier record can be restored."
  }
}

# IMP-05, R-20
run "the_job_may_only_touch_stations_and_its_own_files" {
  command = apply

  assert {
    condition = alltrue([
      for s in jsondecode(module.municipal_import.role_policy.policy).Statement :
      flatten([s.Resource]) != [aws_dynamodb_table.spots.arn] || (
        flatten([s.Action]) == ["dynamodb:UpdateItem"] &&
        s.Condition["ForAllValues:StringLike"]["dynamodb:LeadingKeys"] == ["*-*"] &&
        s.Condition["Null"]["dynamodb:LeadingKeys"] == "false"
      )
    ])
    error_message = "On spots the job may only update rows whose key holds a hyphen: a station."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(module.municipal_import.role_policy.policy).Statement :
      flatten([s.Action]) == ["s3:PutObject"] &&
      flatten([s.Resource]) == ["${aws_s3_bucket.municipal.arn}/municipal-spots.geojson"]
    ])
    error_message = "The job writes only its record, never a city's file."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(module.municipal_import.role_policy.policy).Statement :
      flatten([s.Action]) == ["s3:GetObject"] && toset(flatten([s.Resource])) == toset([
        "${aws_s3_bucket.municipal.arn}/files/*",
        "${aws_s3_bucket.municipal.arn}/municipal-spots.geojson",
      ])
    ])
    error_message = "The job reads the dropped files and its record."
  }

  assert {
    condition = alltrue([
      for s in jsondecode(module.municipal_import.role_policy.policy).Statement : alltrue([
        for a in flatten([s.Action]) : !strcontains(a, "Delete") && !endswith(a, "*")
      ])
    ])
    error_message = "The import deletes nothing and has no wildcard action."
  }
}

run "it_runs_monthly_and_once_on_deploy" {
  command = apply

  assert {
    condition     = aws_cloudwatch_event_rule.municipal_import.schedule_expression == "cron(0 3 2 * ? *)"
    error_message = "The import runs monthly (shared/constants/api.json)."
  }

  assert {
    condition     = aws_cloudwatch_event_target.municipal_import.arn == module.municipal_import.function.arn
    error_message = "The rule starts the import."
  }

  assert {
    condition = (
      aws_lambda_permission.municipal_import_rule.principal == "events.amazonaws.com" &&
      aws_lambda_permission.municipal_import_rule.source_arn == aws_cloudwatch_event_rule.municipal_import.arn
    )
    error_message = "Only that rule may invoke it."
  }

  assert {
    condition     = aws_lambda_invocation.municipal_first_load.function_name == module.municipal_import.function.function_name
    error_message = "The deploy runs the first load."
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.municipal_import_failed.metric_name == "Errors" &&
      aws_cloudwatch_metric_alarm.municipal_import_failed.treat_missing_data == "notBreaching" &&
      contains(aws_cloudwatch_metric_alarm.municipal_import_failed.alarm_actions, aws_sns_topic.cost_alerts.arn)
    )
    error_message = "A failed run emails the owner."
  }

  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.municipal_source_failed.pattern == "\"${jsondecode(file("${path.module}/../../shared/constants/municipal.json")).failed_marker}\"" &&
      aws_cloudwatch_log_metric_filter.municipal_source_failed.log_group_name == "/aws/lambda/${module.municipal_import.function.function_name}" &&
      aws_cloudwatch_metric_alarm.municipal_source_failed.metric_name == aws_cloudwatch_log_metric_filter.municipal_source_failed.metric_transformation[0].name &&
      aws_cloudwatch_metric_alarm.municipal_source_failed.treat_missing_data == "notBreaching" &&
      contains(aws_cloudwatch_metric_alarm.municipal_source_failed.alarm_actions, aws_sns_topic.cost_alerts.arn)
    )
    error_message = "A failed source emails the owner."
  }
}
