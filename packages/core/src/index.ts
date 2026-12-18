export { Model } from "./model/base-model.js";
export { LazyCollection } from "./model/collection.js";
export type { Hydrated, LazyReference } from "./model/hydration.js";
export {
  makeObservableProperty,
  makeReferenceModelProperty,
  setBoxFactory,
} from "./model/observability.js";
export type {
  DisposeFn,
  ObservableArray,
  ObservableBox,
  ObservableMap,
  ObservableOptions,
  ReactionOptions,
  ReactivityAdapter,
} from "./reactivity/adapter.js";
export { noopReactivityAdapter } from "./reactivity/adapter.js";
export {
  BackReference,
  ClientModel,
  OneToMany,
  Property,
  Reference,
  ReferenceArray,
} from "./schema/decorators.js";
export type { ParsedBootstrapLine } from "./protocol/index.js";
export {
  finalizeBootstrapMetadata,
  isSupportedSyncActionType,
  isUnsupportedSyncActionError,
  normalizeBootstrapMetadata,
  parseBootstrapLine,
  parseDeltaPacket,
  parseSyncAction,
  readNdjsonLines,
  UNSUPPORTED_SYNC_ACTION,
  UnsupportedSyncActionError,
} from "./protocol/index.js";
export {
  deserializeModelRecord,
  isAlreadySerializedValue,
  serializeModelRecord,
} from "./schema/codec.js";
export type { CancelScheduled, SyncRuntime } from "./runtime/index.js";
export { delay, systemRuntime } from "./runtime/index.js";
export { computeSchemaHash } from "./schema/hash.js";
export { ModelRegistry } from "./schema/registry.js";
export {
  MODEL_SNAPSHOT_VERSION,
  serializeModelSnapshot,
} from "./schema/snapshot.js";
export type {
  CanonicalModelEntry,
  CanonicalProperty,
  ModelSnapshotDocument,
} from "./schema/snapshot.js";
export type { PropertySerializer } from "./schema/types.js";
export type {
  FieldDefinition,
  ModelDefinition,
  ModelMetadata,
  ModelRegistrySnapshot,
  SchemaDefinition,
  TransactionAction,
} from "./schema/types.js";
export type { SerializedModelData, SyncStore } from "./store/types.js";
export { applyDeltas } from "./sync/delta-applier.js";
export type {
  ConflictEffect,
  RebaseConflict,
  RebaseOptions,
  RebaseOriginalPatch,
} from "./sync/rebase.js";
export {
  rebaseOriginals,
  rebaseTransactions,
  resolveConflictEffect,
} from "./sync/rebase.js";
export type { SyncId } from "./sync/sync-id.js";
export {
  compareSyncId,
  isSyncIdGreaterThan,
  maxSyncId,
  parseSyncId,
  ZERO_SYNC_ID,
} from "./sync/sync-id.js";
export type {
  BatchLoadOptions,
  BatchRequest,
  BootstrapMetadata,
  BootstrapOptions,
  ConnectionState,
  DeltaPacket,
  DeltaSubscription,
  ModelRow,
  SubscribeOptions,
  SyncAction,
  SyncActionType,
  SyncClientState,
} from "./sync/types.js";
export type {
  ArchiveTransactionOptions,
  UnarchiveTransactionOptions,
} from "./transaction/archive.js";
export {
  captureArchiveState,
  createArchivePayload,
  createUnarchivePatch,
  createUnarchivePayload,
  readArchivedAt,
} from "./transaction/archive.js";
export {
  createArchiveTransaction,
  createDeleteTransaction,
  createInsertTransaction,
  createTransactionBatch,
  createUnarchiveTransaction,
  createUndoTransaction,
  createUpdateTransaction,
} from "./transaction/create.js";
export type {
  MutateResult,
  Transaction,
  TransactionBatch,
  TransactionResult,
  TransactionState,
} from "./transaction/types.js";
export { generateUUID, getOrCreateClientId } from "./utils/idempotency.js";
export { replaceUndefinedWithNull } from "./utils/records.js";
