// How each person in the Family app (family.ts) is related to the family, seen from our children: shared by the
// server and web/family. Sleep tracks the members whose relationship is 'child'. The list's order is the order
// the Family app shows them in. Keys are stored in family_members.relationship: never rename one.

export const RELATIONSHIPS = [
  { key: 'parent', label: 'Parent', plural: 'Parents' },
  { key: 'child', label: 'Our child', plural: 'Our children' },
  { key: 'grandparent', label: 'Grandparent', plural: 'Grandparents' },
  { key: 'aunt_uncle', label: 'Aunt or uncle', plural: 'Aunts and uncles' },
  { key: 'cousin', label: 'Cousin', plural: 'Cousins' },
  { key: 'friend', label: 'Friend', plural: 'Friends' },
  { key: 'other', label: 'Other', plural: 'Others' },
] as const;

export type Relationship = (typeof RELATIONSHIPS)[number]['key'];

export const isRelationship = (v: unknown): v is Relationship => RELATIONSHIPS.some((r) => r.key === v);

export const relationshipLabel = (key: string) => RELATIONSHIPS.find((r) => r.key === key)?.label ?? key;

/** Where a relationship comes in the list (unknown keys last). */
export const relationshipOrder = (key: string) => {
  const i = RELATIONSHIPS.findIndex((r) => r.key === key);
  return i < 0 ? RELATIONSHIPS.length : i;
};
