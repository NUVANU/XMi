import type {Item} from "../shared-types/domain.ts";

/** Only an exact duplicate of an already confirmed typed fact can carry forward here.
 * Domain-specific refinements stay on the ordinary technical review path. */
export function preservesApprovedBoundary(item: Item, baseline: Item[]): boolean {
  return baseline.some(prior => prior.status === "CONFIRMED" && prior.type === item.type &&
    prior.statement === item.statement && JSON.stringify(prior.tags ?? []) === JSON.stringify(item.tags ?? []));
}
