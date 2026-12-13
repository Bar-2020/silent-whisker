import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { STATUS_FORBIDDEN, STATUS_UNAUTHORIZED } from '../../shared/constants/http';
import { MEMBER_STATUS } from '../../shared/constants/member-status';
import { TERMS_VERSION } from '../../shared/constants/profile';
import { Refusal, refuse, verifiedClaims } from './api';
import type { ApiEvent } from './api.types';
import type { IdTokenClaims } from './schemas/claims.schema';
import type { UserRow } from './schemas/user-row.schema';
import { readUserRow } from './users';

/** The member a request is from: the verified token, and their row (none until the first `GET /profile`). */
export interface CallingMember {
  readonly claims: IdTokenClaims;
  readonly user: UserRow | undefined;
}

/**
 * The one way a handler learns who is calling (R-22, D-109). The token must be a verified ID token
 * and the account must not be deleted: a token stays valid at the API's front door until it
 * expires, so a deleted account's token is refused here, by every route.
 */
export async function readCallingMember(
  event: ApiEvent,
  db: DynamoDBDocumentClient,
  usersTable: string,
  consistent = false
): Promise<CallingMember> {
  const claims = verifiedClaims(event);
  if (!claims) throw new Refusal(refuse(STATUS_UNAUTHORIZED, 'UNAUTHORIZED'));
  const user = await readUserRow(db, usersTable, claims.sub, consistent);
  if (user?.deleted_at !== undefined)
    throw new Refusal(refuse(STATUS_UNAUTHORIZED, 'UNAUTHORIZED'));
  return { claims, user };
}

/**
 * The caller's own row, for a route that needs the current terms accepted: every route but the
 * profile ones (R-36, D-69). Refuses as `readCallingMember` does, and when the terms are not accepted.
 * A route that writes reads the row consistently and refuses a banned member (R-08), before the
 * terms, so a banned member is told so (D-92).
 */
export async function readMemberWithAcceptedTerms(
  event: ApiEvent,
  db: DynamoDBDocumentClient,
  usersTable: string,
  forWrite = false
): Promise<UserRow> {
  const { user } = await readCallingMember(event, db, usersTable, forWrite);
  if (forWrite && user?.status === MEMBER_STATUS.banned) {
    throw new Refusal(refuse(STATUS_FORBIDDEN, 'BANNED'));
  }
  if (user?.terms_version !== TERMS_VERSION) {
    throw new Refusal(refuse(STATUS_FORBIDDEN, 'TERMS_REQUIRED'));
  }
  return user;
}
