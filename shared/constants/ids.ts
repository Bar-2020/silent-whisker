/** A ULID is 26 characters of Crockford's base32: 10 of time in milliseconds, then 16 of chance (docs/DATA.md, Keys). */
export const ID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const ID_TIME_CHARACTERS = 10;
export const ID_RANDOM_CHARACTERS = 16;
