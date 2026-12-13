mock_provider "aws" {
  source = "./tests/mocks/aws"
}

mock_provider "archive" {}

# INFRA-14, D-26, D-77, D-121, D-143.
run "the_spots_table_is_inside_six_read_and_three_write_units" {
  command = apply

  assert {
    condition = (
      aws_dynamodb_table.spots.billing_mode == "PROVISIONED" &&
      aws_dynamodb_table.spots.hash_key == "spot_id" &&
      aws_dynamodb_table.spots.deletion_protection_enabled
    )
    error_message = "spots is provisioned, keyed by spot_id, with delete protection (D-26, D-77, DATA.md)."
  }

  assert {
    condition = (
      aws_dynamodb_table.spots.read_capacity +
      sum([for index in aws_dynamodb_table.spots.global_secondary_index : index.read_capacity]) == 6 &&
      aws_dynamodb_table.spots.write_capacity +
      sum([for index in aws_dynamodb_table.spots.global_secondary_index : index.write_capacity]) == 3
    )
    error_message = "spots and its two indexes take 6 read and 3 write units in all (D-26, DATA.md)."
  }
}

run "the_spots_indexes_serve_the_map_search_and_the_admin_list" {
  command = apply

  assert {
    condition = one([
      for index in aws_dynamodb_table.spots.global_secondary_index :
      index.projection_type == "INCLUDE" &&
      toset(index.non_key_attributes) == toset(jsondecode(file("${path.module}/../../shared/constants/spot-index.json")).map_fields) &&
      [for key in index.key_schema : "${key.attribute_name}:${key.key_type}"] == ["geo_cell:HASH"]
      if index.name == "geo_cell"
    ])
    error_message = "Index geo_cell is keyed by geo_cell and projects only the fields of spot-index.json (D-121)."
  }

  assert {
    condition = one([
      for index in aws_dynamodb_table.spots.global_secondary_index :
      index.projection_type == "INCLUDE" &&
      toset(index.non_key_attributes) == toset(jsondecode(file("${path.module}/../../shared/constants/spot-index.json")).search_fields) &&
      [for key in index.key_schema : "${key.attribute_name}:${key.key_type}"] == ["spot_status:HASH", "created_at:RANGE"]
      if index.name == "spot_status"
    ])
    error_message = "Index spot_status is keyed by spot_status then created_at and projects only the search_fields of spot-index.json (D-143)."
  }
}
