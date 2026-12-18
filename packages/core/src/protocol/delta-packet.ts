import {
  compareSyncId,
  maxSyncId,
  parseSyncId,
  ZERO_SYNC_ID,
} from "../sync/sync-id.js";
import type { DeltaPacket, SyncAction, SyncActionType } from "../sync/types.js";

/** `code` of {@link UnsupportedSyncActionError}. */
export const UNSUPPORTED_SYNC_ACTION = "UNSUPPORTED_SYNC_ACTION";

/**
 * A delta carried a well-formed action this build cannot apply: an action
 * letter newer than it (a newer server). Unlike a malformed action this is not
 * garbage to skip. The packet holds real changes, so skipping it and taking a
 * later packet's cursor loses them for good. A client must apply none of the
 * packet, keep its cursor, and re-bootstrap: a bootstrap returns rows, not
 * actions, so an older client still converges with a newer server.
 */
export class UnsupportedSyncActionError extends Error {
  readonly code = UNSUPPORTED_SYNC_ACTION;
  readonly action: string;
  readonly syncId: string;
  readonly modelName: string;
  readonly modelId: string;

  constructor(action: {
    action: string;
    syncId: string;
    modelName: string;
    modelId: string;
  }) {
    super(
      `Unknown action: ${action.action} (${action.modelName}:${action.modelId} at sync id ${action.syncId}). ` +
        "This client predates it: apply none of the packet, keep the cursor and re-bootstrap."
    );
    this.name = "UnsupportedSyncActionError";
    this.action = action.action;
    this.syncId = action.syncId;
    this.modelName = action.modelName;
    this.modelId = action.modelId;
  }
}

/**
 * Matches by `code`, not `instanceof`, so it holds across duplicated copies
 * of this package and for errors a transport rebuilt.
 */
export const isUnsupportedSyncActionError = (
  error: unknown
): error is Error & { code: typeof UNSUPPORTED_SYNC_ACTION } =>
  error instanceof Error &&
  "code" in error &&
  error.code === UNSUPPORTED_SYNC_ACTION;

const SYNC_ACTION_TYPES: ReadonlySet<string> = new Set<SyncActionType>([
  "I",
  "U",
  "D",
  "A",
  "V",
  "C",
  "G",
  "S",
]);

/**
 * Whether this build can apply a wire action letter. The accepted set is the
 * eight documented on `SyncActionType`, not the five row-carrying ones — see
 * its doc comment for why `"C"`, `"G"` and `"S"` belong here.
 */
export const isSupportedSyncActionType = (
  action: string
): action is SyncActionType => SYNC_ACTION_TYPES.has(action);

/**
 * Narrows a decoded action's letter, telling a newer server's action apart
 * from garbage. Only an action that is otherwise well formed reads as a newer
 * server's ({@link UnsupportedSyncActionError}); an empty letter, an empty
 * model or a zero id is garbage, as before.
 */
const narrowAction = (decoded: {
  action: string;
  syncId: string;
  modelName: string;
  modelId: string;
}): SyncActionType => {
  if (isSupportedSyncActionType(decoded.action)) {
    return decoded.action;
  }
  if (
    decoded.action === "" ||
    decoded.modelName === "" ||
    decoded.modelId === "" ||
    compareSyncId(decoded.syncId, ZERO_SYNC_ID) <= 0
  ) {
    throw new Error(`Unknown action: ${decoded.action}`);
  }
  throw new UnsupportedSyncActionError(decoded);
};

/**
 * Parses a raw sync action payload into a SyncAction.
 *
 * This is the **client-side** decoder: it reads server-authored bytes off the
 * wire, and its leniency is deliberate. A missing or null `data` becomes `{}`
 * and an unparseable `createdAt` is dropped rather than thrown on, because a
 * single odd field on one action must not tear down a sync session the user is
 * mid-edit in; the fields it does throw on (`syncId`, `modelName`, `modelId`,
 * `action`) are the ones without which the action cannot be routed at all.
 *
 * `parseSyncActionOutput` in `@stratasync/server` looks like a duplicate of
 * this and is not. It parses the server's *own* `serializeSyncActionOutput`
 * output back off the Redis delta channel, where a malformed message is a bug
 * in this codebase rather than a peer being generous — so it rejects all three
 * of the cases above. Conversely it does not validate the action letter, since
 * the server writes that letter itself.
 *
 * Keep the two asymmetric. Making this one strict turns a tolerable server
 * quirk into a broken client; making that one lenient lets a corrupt internal
 * message through silently. Both are pinned by
 * `corpus/vectors/parse-sync-action.json` and
 * `corpus/vectors/parse-sync-action-output.json`.
 */
export const parseSyncAction = (raw: Record<string, unknown>): SyncAction => {
  const syncIdRaw = raw.syncId ?? raw.id;
  if (syncIdRaw === undefined) {
    throw new TypeError("Sync action is missing syncId/id");
  }
  const parsedSyncId = parseSyncId(syncIdRaw, "Sync action syncId/id");

  const { modelName } = raw;
  if (typeof modelName !== "string") {
    throw new TypeError("Sync action is missing modelName");
  }

  const { modelId } = raw;
  if (typeof modelId !== "string") {
    throw new TypeError("Sync action is missing modelId");
  }

  const actionRaw = raw.action;
  if (typeof actionRaw !== "string") {
    throw new TypeError("Sync action is missing action");
  }
  const action = narrowAction({
    action: actionRaw,
    modelId,
    modelName,
    syncId: parsedSyncId,
  });

  const createdAtRaw = raw.createdAt;
  let createdAt: Date | undefined;
  if (typeof createdAtRaw === "string" || typeof createdAtRaw === "number") {
    const parsedDate = new Date(createdAtRaw);
    if (!Number.isNaN(parsedDate.getTime())) {
      createdAt = parsedDate;
    }
  }

  const groupsRaw = raw.groups;
  const groups = Array.isArray(groupsRaw)
    ? groupsRaw.filter((group): group is string => typeof group === "string")
    : undefined;

  const groupId = typeof raw.groupId === "string" ? raw.groupId : undefined;
  const data =
    typeof raw.data === "object" &&
    raw.data !== null &&
    !Array.isArray(raw.data)
      ? (raw.data as Record<string, unknown>)
      : {};

  const result: SyncAction = {
    action,
    data,
    id: parsedSyncId,
    modelId,
    modelName,
  };

  if (groupId !== undefined) {
    result.groupId = groupId;
  }
  if (groups !== undefined) {
    result.groups = groups;
  }
  if (typeof raw.clientTxId === "string") {
    result.clientTxId = raw.clientTxId;
  }
  if (typeof raw.clientId === "string") {
    result.clientId = raw.clientId;
  }
  if (createdAt !== undefined) {
    result.createdAt = createdAt;
  }

  return result;
};

const isGroupChangeAction = (action: SyncAction): boolean =>
  action.action === "G" || action.action === "S";

/**
 * Parses every object member of a packet's actions; other members are
 * skipped. When some fail, which error the packet raises does not depend on
 * where each sits: an action this build predates
 * ({@link UnsupportedSyncActionError}) wins over a malformed one, because
 * treating the packet as garbage to drop is what loses data, while failing on
 * it costs only a re-bootstrap.
 *
 * One exception: a packet that also holds a group change (`G` or `S`) and no
 * malformed action decodes without the actions this build predates. A group
 * change may revoke access, and the client must quarantine on it before
 * anything else; failing the packet would hide it behind the unknown action
 * and leave revoked rows on screen until a backed-off re-bootstrap. Nothing
 * is lost by dropping the unknown actions: a client applies no part of a
 * packet with a group change, keeps its cursor and re-bootstraps, and the
 * snapshot carries their effect as rows.
 */
const parseActions = (items: unknown[]): SyncAction[] => {
  const actions: SyncAction[] = [];
  let unsupported: Error | undefined;
  let malformed: Error | undefined;
  for (const item of items) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    try {
      actions.push(parseSyncAction(item as Record<string, unknown>));
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (isUnsupportedSyncActionError(failure)) {
        unsupported ??= failure;
      } else {
        malformed ??= failure;
      }
    }
  }
  if (
    unsupported !== undefined &&
    (malformed !== undefined || !actions.some(isGroupChangeAction))
  ) {
    // oxlint-disable-next-line no-throw-literal -- an Error, rethrown as caught
    throw unsupported;
  }
  if (malformed !== undefined) {
    // oxlint-disable-next-line no-throw-literal -- an Error, rethrown as caught
    throw malformed;
  }
  return actions;
};

/**
 * Parses a raw delta packet payload into a DeltaPacket. Accepts a bare array
 * of actions, a `{ type: "delta", packet }` envelope, a direct
 * `{ actions, lastSyncId }` object, or a single action object.
 */
export const parseDeltaPacket = (raw: unknown): DeltaPacket | null => {
  if (Array.isArray(raw)) {
    const actions = parseActions(raw);
    // oxlint-disable-next-line no-array-reduce
    const lastSyncId = actions.reduce(
      (max, action) => maxSyncId(max, action.id),
      ZERO_SYNC_ID
    );
    return { actions, lastSyncId };
  }

  if (typeof raw !== "object" || raw === null) {
    return null;
  }

  const payload = raw as Record<string, unknown>;

  if (
    payload.type === "delta" &&
    payload.packet &&
    typeof payload.packet === "object"
  ) {
    return parseDeltaPacket(payload.packet);
  }

  if (Array.isArray(payload.actions)) {
    const actions = parseActions(payload.actions);
    const lastSyncIdRaw = payload.lastSyncId;
    const lastSyncId =
      // oxlint-disable-next-line no-array-reduce
      lastSyncIdRaw === undefined
        ? // oxlint-disable-next-line no-array-reduce
          actions.reduce(
            (max, action) => maxSyncId(max, action.id),
            ZERO_SYNC_ID
          )
        : parseSyncId(lastSyncIdRaw, "Delta packet lastSyncId");

    const packet: DeltaPacket = {
      actions,
      lastSyncId,
    };
    if (typeof payload.hasMore === "boolean") {
      packet.hasMore = payload.hasMore;
    }
    return packet;
  }

  if (payload.action && payload.modelName && payload.modelId) {
    const action = parseSyncAction(payload);
    return {
      actions: [action],
      lastSyncId: action.id,
    };
  }

  return null;
};
