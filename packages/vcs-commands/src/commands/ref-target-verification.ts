/**
 * What git checks of each ref update's new value, unless the caller passes
 * `REF_SKIP_OID_VERIFICATION` (`git remote rename`, clone's initial transaction): the object
 * must exist (`parse_object`), and a branch (`is_branch`: `HEAD` or a ref under `refs/heads/`)
 * must name a commit. git 2.5x
 * checks in refs.c's `ref_transaction_update`, when the update is queued (before the
 * reference-transaction hook hears `preparing`), the name as asked; git 2.43 checked in the
 * files backend's `write_ref_to_lockfile`, while preparing the transaction, the ref actually
 * written (a symbolic ref's referent), its message wrapped in `cannot update ref '<ref>': `.
 * The ref stores write any well-formed id; commands that write refs where git checks ask this
 * first.
 */
import type { GitObjects, ObjectId, ObjectTypeString } from "@statewalker/vcs-core";
import { isNullObjectId } from "@statewalker/vcs-utils";

/** Why `ref_transaction_update` refuses an update, with git's words. */
export interface RefTargetRefusal {
  /** The ref as the update names it */
  name: string;
  /** The value it would write */
  objectId: ObjectId;
  /** `missing-object`: no such object; `non-commit`: not a commit, for a branch or HEAD */
  reason: "missing-object" | "non-commit";
  /**
   * git's message, without its prefix (update-ref dies with `fatal: `, fetch reports it with
   * `error: `): `trying to write ref '<ref>' with nonexistent object <id>`, `trying to write
   * non-commit object <id> to branch '<ref>'`; under 2.43 `cannot update ref '<ref>': ` first
   */
  message: string;
  /** Found while preparing the transaction (2.43), not when queueing the update (2.5x) */
  whilePreparing: boolean;
}

/** How {@link verifyRefTarget} checks. */
export interface RefTargetOptions {
  /** The git version followed (default 2.5x) */
  compatibility?: "2.43" | "2.56";
  /**
   * The ref a symbolic name is written through (2.43 checks the referent): the name
   * itself when undefined or not symbolic
   */
  resolveWritten?: (name: string) => Promise<string>;
}

/** An update as {@link verifyRefTarget} reads it (a `RefCommand` is one). */
export interface RefTargetUpdate {
  name: string;
  new: ObjectId | null;
}

/**
 * The refusal of one update, or undefined when git queues it: a deletion (or the null id) is
 * never checked; `name` is the ref as asked (2.5x) or as written (2.43, through
 * `resolveWritten`).
 *
 * @example
 * ```typescript
 * const refusal = await verifyRefTarget(history.objects, { name: "refs/heads/x", new: tagId });
 * if (refusal) throw new GitApiError(`fatal: ${refusal.message}`);
 * ```
 */
export async function verifyRefTarget(
  objects: GitObjects,
  update: RefTargetUpdate,
  options: RefTargetOptions = {},
): Promise<RefTargetRefusal | undefined> {
  const id = update.new;
  if (id === null || isNullObjectId(id)) return undefined;
  const legacy = options.compatibility === "2.43";
  const name =
    legacy && options.resolveWritten
      ? await options.resolveWritten(update.name).catch(() => update.name)
      : update.name;
  const refusal = (reason: RefTargetRefusal["reason"], text: string): RefTargetRefusal => ({
    name,
    objectId: id,
    reason,
    message: legacy ? `cannot update ref '${name}': ${text}` : text,
    whilePreparing: legacy,
  });
  const type = await storedType(objects, id);
  if (!type) {
    return refusal("missing-object", `trying to write ref '${name}' with nonexistent object ${id}`);
  }
  // refs.c's is_branch: HEAD or a name under refs/heads/
  if (type !== "commit" && (name === "HEAD" || name.startsWith("refs/heads/"))) {
    return refusal("non-commit", `trying to write non-commit object ${id} to branch '${name}'`);
  }
  return undefined;
}

/**
 * The object's type as `parse_object` finds it, or undefined when there is none: a packed
 * copy's entry headers when the store reads them, else the object read (in a partial clone,
 * that read fetches an absent promised object, as git's does).
 */
async function storedType(
  objects: GitObjects,
  id: ObjectId,
): Promise<ObjectTypeString | undefined> {
  try {
    const known = (await objects.header?.(id))?.type;
    if (known) return known;
    const object = await objects.get(id);
    if (!object) return undefined;
    await object.content[Symbol.asyncIterator]().return?.();
    return object.type;
  } catch {
    // (an object git cannot parse is no object to write)
    return undefined;
  }
}

/**
 * The first refusal among `updates`, in the order a transaction queues them (git dies at the
 * first: nothing of the transaction is written and its hook hears nothing), or undefined.
 */
export async function verifyRefTargets(
  objects: GitObjects,
  updates: readonly RefTargetUpdate[],
  options: RefTargetOptions = {},
): Promise<RefTargetRefusal | undefined> {
  for (const update of updates) {
    const refusal = await verifyRefTarget(objects, update, options);
    if (refusal) return refusal;
  }
  return undefined;
}
