import { categories } from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";

type QueryDb = DB | Tx;

/**
 * Expands one or more category IDs across all active descendant subcategories
 * (`categories.parentId`) with cycle protection.
 */
export async function expandCategorySubtreeIds(
  db: QueryDb,
  seedCategoryIds: readonly number[],
  options: { storeVisibleOnly?: boolean } = {},
): Promise<number[]> {
  const seeds = Array.from(
    new Set(
      seedCategoryIds
        .map(Number)
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  );
  if (seeds.length === 0) return [];

  const rows = await db
    .select({
      id: categories.id,
      parentId: categories.parentId,
      isActive: categories.isActive,
      showInStore: categories.showInStore,
    })
    .from(categories);

  const byId = new Map<
    number,
    { id: number; parentId: number | null; isActive: boolean; showInStore: boolean }
  >();
  const childrenByParent = new Map<number, number[]>();
  for (const row of rows) {
    const id = Number(row.id);
    const parentId = row.parentId == null ? null : Number(row.parentId);
    const isActive = row.isActive !== false;
    const showInStore = row.showInStore !== false;
    byId.set(id, { id, parentId, isActive, showInStore });
    if (parentId != null) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(id);
      childrenByParent.set(parentId, list);
    }
  }

  const isEligible = (id: number): boolean => {
    const node = byId.get(id);
    if (!node) return true; // Preserve explicit seed if table row is absent in mock/unit test
    if (!node.isActive) return false;
    if (options.storeVisibleOnly && !node.showInStore) return false;
    return true;
  };

  const expanded = new Set<number>();
  const queue: number[] = [];
  for (const seed of seeds) {
    if (!isEligible(seed)) continue;
    expanded.add(seed);
    queue.push(seed);
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = childrenByParent.get(current) ?? [];
    for (const childId of children) {
      if (expanded.has(childId)) continue;
      if (!isEligible(childId)) continue;
      expanded.add(childId);
      queue.push(childId);
    }
  }

  return Array.from(expanded).sort((a, b) => a - b);
}
