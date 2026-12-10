// Turns each kind of source (docs/SOURCES.md) into the same plain rows; nothing is checked here.
import { GetObjectCommand } from '@aws-sdk/client-s3';
import type { S3Client } from '@aws-sdk/client-s3';
import { parse } from 'csv-parse/sync';
import { readSheet } from 'read-excel-file/node';
import municipalNames from '../../shared/constants/municipal.json';
import {
  MUNICIPAL_FETCH_TIMEOUT_MS,
  MUNICIPAL_MAX_BYTES,
  MUNICIPAL_MAX_STATIONS,
  MUNICIPAL_USER_AGENT,
} from '../../shared/constants/municipal';
import {
  cellTextSchema,
  cityCollectionSchema,
  cityFeatureSchema,
  cityTableSchema,
} from '../shared/schemas/municipal-spots.schema';
import type { ReadableSource, SourceRow } from './municipal-import.types';

interface Fields {
  readonly name?: string;
  readonly address: string;
  readonly x?: string;
  readonly y?: string;
}

// shortcut: the whole answer is read before its size is checked; stream it if a source ever sends
// hundreds of MB.
async function fetchJson(url: string | URL): Promise<unknown> {
  const response = await fetch(url, {
    headers: { 'user-agent': MUNICIPAL_USER_AGENT },
    signal: AbortSignal.timeout(MUNICIPAL_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`The source answered ${String(response.status)}`);
  const text = await response.text();
  if (Buffer.byteLength(text) > MUNICIPAL_MAX_BYTES)
    throw new Error('The answer of the source is too large');
  return JSON.parse(text);
}

/** Every page of a map server layer; the "there is more" flag sits at the top, under `properties`, or both. */
async function mapServerFeatures(layer: string): Promise<unknown[]> {
  const features: unknown[] = [];
  for (;;) {
    const url = new URL(`${layer}/query`);
    url.search = new URLSearchParams({
      where: '1=1',
      outFields: '*',
      outSR: '4326',
      f: 'geojson',
      resultOffset: String(features.length),
    }).toString();
    const page = cityCollectionSchema.parse(await fetchJson(url));
    features.push(...page.features);
    const more = page.exceededTransferLimit ?? page.properties?.exceededTransferLimit ?? false;
    if (!more || page.features.length === 0 || features.length > MUNICIPAL_MAX_STATIONS) {
      return features;
    }
  }
}

function featureRow(raw: unknown, fields: Fields): SourceRow {
  const feature = cityFeatureSchema.safeParse(raw).data;
  const [x, y] = feature?.geometry?.coordinates ?? [];
  const property = (field: string | undefined) => feature?.properties?.[field ?? ''];
  return { name: property(fields.name), address: property(fields.address), x, y };
}

/** Hebrew Excel saves a CSV as Windows-1255, so text that is not UTF-8 is read as that. */
function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1255').decode(bytes);
  }
}

function csvTable(bytes: Uint8Array): unknown {
  const text = decode(bytes);
  const [header = ''] = text.split('\n');
  const delimiter = [';', '\t'].find((mark) => header.includes(mark)) ?? ',';
  return parse(text, {
    delimiter,
    // Files typed by hand write ת"א with a bare quote mark.
    relax_quotes: true,
    relax_column_count: true,
    skip_empty_lines: true,
    skip_records_with_empty_values: true,
  });
}

async function fileTable(s3: S3Client, bucket: string, file: string): Promise<unknown[][]> {
  const { Body, ContentLength = 0 } = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: `${municipalNames.files_prefix}${file}` })
  );
  if (ContentLength > MUNICIPAL_MAX_BYTES) throw new Error('The file is too large');
  const bytes = (await Body?.transformToByteArray()) ?? new Uint8Array();
  if (bytes.length > MUNICIPAL_MAX_BYTES) throw new Error('The file is too large');
  const table = file.endsWith('.xlsx') ? await readSheet(Buffer.from(bytes)) : csvTable(bytes);
  return cityTableSchema.parse(table);
}

function tableRows([header = [], ...body]: unknown[][], fields: Fields): SourceRow[] {
  const names = header.map((cell) => cellTextSchema.parse(cell));
  const columnOf = (field: string | undefined): number => {
    if (field === undefined) return -1;
    const index = names.indexOf(field);
    if (index === -1) throw new Error(`The file has no column "${field}"`);
    return index;
  };
  const [name, address, x, y] = [fields.name, fields.address, fields.x, fields.y].map(columnOf);
  return body.map((row) => ({ name: row[name], address: row[address], x: row[x], y: row[y] }));
}

async function rowsOf(source: ReadableSource, s3: S3Client, bucket: string): Promise<SourceRow[]> {
  switch (source.kind) {
    case 'arcgis': {
      const features = await mapServerFeatures(source.url);
      return features.map((feature) => featureRow(feature, source.fields));
    }
    case 'geojson': {
      const { features } = cityCollectionSchema.parse(await fetchJson(source.url));
      return features.map((feature) => featureRow(feature, source.fields));
    }
    case 'csv':
    case 'address_list':
      return tableRows(await fileTable(s3, bucket, source.file), source.fields);
  }
}

export async function readRows(
  source: ReadableSource,
  s3: S3Client,
  bucket: string
): Promise<SourceRow[]> {
  const rows = await rowsOf(source, s3, bucket);
  if (rows.length > MUNICIPAL_MAX_STATIONS) throw new Error('The source has too many rows');
  return rows;
}
