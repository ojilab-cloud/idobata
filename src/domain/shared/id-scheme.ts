/**
 * Shared ID scheme building blocks (docs/development/type-system.md).
 *
 * Each entity file defines its own branded ID type with a non-exported
 * unique symbol: direct casts to a brand are only allowed inside that
 * module, and all other code must go through the corresponding `as*ID`
 * converter.
 */

// UUIDv7: version nibble is 7, variant nibble is 8/9/a/b.
export const UUID_V7_PATTERN =
  "[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
