/**
 * A CLOUD MACHINE BELONGS TO ONE MEMBER (POD-8516; design record docs/design/cloud-machines.md
 * 5.4): it is never shared, and never handed from one active member to another. Its custody moves
 * only when its owner leaves the workspace. The refusal's words, for `machines.share` and
 * `machines.transferOwnership`.
 */
export const CLOUD_MACHINE_NOT_SHARED = 'Cloud machines belong to one member and cannot be shared.'
