/**
 * The switches of the service (ADR-073), each with what counts while no valid file says otherwise. "share-links" is a
 * release flag, on for one organization after the other; once it is on for all, it goes and the join stays.
 */
export const FLAG_DEFAULTS = { "share-links": false };

export type FlagName = keyof typeof FLAG_DEFAULTS;
