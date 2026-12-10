# Feeding spots (DATA.md). The map reads the `geo_cell` index, so it gets most of the read units; search reads the `spot_status` one.

locals {
  spot_index = jsondecode(file("${path.module}/../../shared/constants/spot-index.json"))
}

# Provisioned, inside the always-free units (D-26): 6 read and 3 write over the table and indexes.
resource "aws_dynamodb_table" "spots" {
  name                        = "spots"
  billing_mode                = "PROVISIONED"
  read_capacity               = local.capacity.spots.read
  write_capacity              = local.capacity.spots.write
  hash_key                    = "spot_id"
  deletion_protection_enabled = true

  attribute {
    name = "spot_id"
    type = "S"
  }

  attribute {
    name = "geo_cell"
    type = "S"
  }

  attribute {
    name = "spot_status"
    type = "S"
  }

  attribute {
    name = "created_at"
    type = "S"
  }

  # The map: one query per cell of the box (D-121), answered from the index alone.
  global_secondary_index {
    name = "geo_cell"
    key_schema {
      attribute_name = "geo_cell"
      key_type       = "HASH"
    }
    projection_type    = "INCLUDE"
    non_key_attributes = local.spot_index.map_fields
    read_capacity      = local.capacity.spots_geo_cell_index.read
    write_capacity     = local.capacity.spots_geo_cell_index.write
  }

  # Search's list of approved spots (D-127, D-143), the admins' list and a creator's own waiting or rejected spots.
  global_secondary_index {
    name = "spot_status"
    key_schema {
      attribute_name = "spot_status"
      key_type       = "HASH"
    }
    key_schema {
      attribute_name = "created_at"
      key_type       = "RANGE"
    }
    projection_type    = "INCLUDE"
    non_key_attributes = local.spot_index.search_fields
    read_capacity      = local.capacity.spots_status_index.read
    write_capacity     = local.capacity.spots_status_index.write
  }
}
