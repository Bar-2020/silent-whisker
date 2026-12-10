import { z } from 'zod';
import { MUNICIPAL_PERMISSIONS } from '../../../shared/constants/municipal';
import { POINT_PRECISIONS, CUSTOM_SPOT_DATA_SOURCE } from '../../../shared/constants/spot';
import { mapBoxSchema } from '../../../shared/schemas/spot.schema';

const text = z.string().trim().min(1);

const common = {
  // No dot (D-63), and never the data source of a custom spot.
  id: z
    .string()
    .regex(/^[a-z\d]+(-[a-z\d]+)*$/u)
    .refine((id) => id !== CUSTOM_SPOT_DATA_SOURCE),
  municipality: z.object({ he: text, en: text }),
  permission: z.enum(MUNICIPAL_PERMISSIONS),
  last_checked: z.iso.date(),
};

/** The source's own names of the columns or properties to read. */
const fields = z.object({ name: text.optional(), address: text });

const url = z.url({ protocol: /^https$/u });

/** A file the owner dropped under `files/`: a plain name, never a path. */
const file = z.string().regex(/^[\w.-]+\.(csv|xlsx)$/u);

/** One row of `backend/municipal-import/sources.json` (docs/SOURCES.md). */
const municipalSourceSchema = z.discriminatedUnion('kind', [
  z.object({ ...common, kind: z.literal('arcgis'), url, fields }),
  z.object({ ...common, kind: z.literal('geojson'), url, fields }),
  z.object({
    ...common,
    kind: z.literal('csv'),
    file,
    coordinates: z.enum(['wgs84', 'itm']),
    precision: z.enum(POINT_PRECISIONS).exclude(['geocoded']).default('source_point'),
    fields: fields.extend({ x: text, y: text }),
  }),
  z.object({ ...common, kind: z.literal('address_list'), file, bounds: mapBoxSchema, fields }),
  z.object({ ...common, kind: z.literal('none') }),
]);
export type MunicipalSource = z.infer<typeof municipalSourceSchema>;

export const municipalSourcesSchema = z
  .array(municipalSourceSchema)
  .refine(
    (sources) => new Set(sources.map(({ id }) => id)).size === sources.length,
    'Two sources have the same id'
  );

/** The monthly rule's event carries none of this; a run by hand may. */
export const municipalImportEventSchema = z.object({ accept_drop: z.string().optional() });
