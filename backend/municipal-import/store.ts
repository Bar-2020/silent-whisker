// The import's two outputs: the stored GeoJSON file (also its memory of the last run) and the rows
// of the `spots` table (docs/SOURCES.md).
import { GetObjectCommand, NoSuchKey, PutObjectCommand } from '@aws-sdk/client-s3';
import type { S3Client } from '@aws-sdk/client-s3';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import municipalNames from '../../shared/constants/municipal.json';
import { geoCellOfPoint } from '../../shared/geo/geo-cells';
import { municipalSpotsSchema } from '../shared/schemas/municipal-spots.schema';
import type { MunicipalSpots, StationFeature } from '../shared/schemas/municipal-spots.schema';
import type { SpotRow } from '../shared/schemas/spot-row.schema';

/** None before the first run. A broken one fails the run: reading it as empty would forget removals. */
export async function readStored(s3: S3Client, bucket: string): Promise<MunicipalSpots> {
  try {
    const { Body } = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: municipalNames.baseline_key })
    );
    return municipalSpotsSchema.parse(JSON.parse((await Body?.transformToString()) ?? ''));
  } catch (error) {
    if (error instanceof NoSuchKey) return { type: 'FeatureCollection', sources: {}, features: [] };
    throw error;
  }
}

export async function saveStored(
  s3: S3Client,
  bucket: string,
  stored: MunicipalSpots
): Promise<void> {
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: municipalNames.baseline_key,
      Body: JSON.stringify(stored),
      ContentType: 'application/geo+json',
    })
  );
}

/**
 * One station's row, by its id. An update, so what members logged on it stays: `active` and
 * `created_at` are set only the first time, and nothing else but these fields is touched.
 */
export async function writeSpot(
  db: DynamoDBDocumentClient,
  table: string,
  { geometry, properties }: StationFeature,
  now: string
): Promise<void> {
  const [lng, lat] = geometry.coordinates;
  const refreshed: Partial<SpotRow> = {
    spot_name: properties.name,
    address: properties.address,
    lat,
    lng,
    geo_cell: geoCellOfPoint({ lat, lng }),
    point_precision: properties.precision,
    data_source: properties.source,
    spot_status: properties.status === 'removed' ? 'removed' : 'approved',
  };
  const firstTime: Partial<SpotRow> = { active: true, created_at: now };
  const fields = Object.entries({ ...refreshed, ...firstTime });
  const sets = [
    ...Object.keys(refreshed).map((key) => `#${key} = :${key}`),
    ...Object.keys(firstTime).map((key) => `#${key} = if_not_exists(#${key}, :${key})`),
  ];
  await db.send(
    new UpdateCommand({
      TableName: table,
      Key: { spot_id: properties.id },
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeNames: Object.fromEntries(fields.map(([key]) => [`#${key}`, key])),
      ExpressionAttributeValues: Object.fromEntries(
        fields.map(([key, value]) => [`:${key}`, value])
      ),
    })
  );
}
