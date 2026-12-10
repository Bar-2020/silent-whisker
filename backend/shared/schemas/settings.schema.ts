import { z } from 'zod';

const setting = z.string().min(1);

/** The settings Terraform gives each Lambda (infra/app), by handler. */
export const getProfileSettings = z.object({ USERS_TABLE: setting });

export const deleteProfileSettings = z.object({ USERS_TABLE: setting, USER_POOL_ID: setting });
export type DeleteProfileSettings = z.infer<typeof deleteProfileSettings>;

/** The three read routes of the spots (docs/API.md): the members, to know who asks, and the spots. */
export const readSpotsSettings = z.object({ USERS_TABLE: setting, SPOTS_TABLE: setting });

/** The monthly city list job (D-117). */
export const updateCitiesSettings = z.object({ SITE_BUCKET: setting });

export const updateProfileSettings = z.object({
  USERS_TABLE: setting,
  COUNTERS_TABLE: setting,
  /** The site's bucket, where the city list is (D-117). */
  SITE_BUCKET: setting,
  ALERT_TOPIC_ARN: setting,
  GUARDRAIL_ID: setting,
  GUARDRAIL_VERSION: setting,
});
export type UpdateProfileSettings = z.infer<typeof updateProfileSettings>;

/** The two settings that name the text moderation guardrail (infra/app/text-moderation.tf). */
export type GuardrailSettings = Pick<UpdateProfileSettings, 'GUARDRAIL_ID' | 'GUARDRAIL_VERSION'>;

/** The monthly import of the cities' feeding stations (docs/SOURCES.md). */
export const municipalImportSettings = z.object({
  SPOTS_TABLE: setting,
  IMPORT_BUCKET: setting,
  GEOCODE_CACHE_TABLE: setting,
  COUNTERS_TABLE: setting,
});
export type MunicipalImportSettings = z.infer<typeof municipalImportSettings>;

/** The new-spot route (docs/API.md "Create a spot"): the member, the spots, the geocoder's cache and the text check. */
export const createSpotSettings = z.object({
  USERS_TABLE: setting,
  SPOTS_TABLE: setting,
  COUNTERS_TABLE: setting,
  GEOCODE_CACHE_TABLE: setting,
  ALERT_TOPIC_ARN: setting,
  GUARDRAIL_ID: setting,
  GUARDRAIL_VERSION: setting,
});
export type CreateSpotSettings = z.infer<typeof createSpotSettings>;

/** The hourly re-check job (D-126): no member, so no users table. */
export const recheckSpotsSettings = z.object({
  SPOTS_TABLE: setting,
  COUNTERS_TABLE: setting,
  ALERT_TOPIC_ARN: setting,
  GUARDRAIL_ID: setting,
  GUARDRAIL_VERSION: setting,
});
export type RecheckSpotsSettings = z.infer<typeof recheckSpotsSettings>;
