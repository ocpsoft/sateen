/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

export {
  Broadcast,
  type BroadcastReducer,
  deriveWorkerSliceName,
  getAllBroadcastReducers,
  getMethodBroadcastReducer,
  getRemoteWorkerMetadata,
  getZeroCopyMethods,
  hasZeroCopyMethod,
  type RemoteSessionFactory,
  type RemoteSessionHandle,
  RemoteWorker,
  type RemoteWorkerMode,
  type RemoteWorkerOptions,
  SerializableBean,
  type WorkerFallbackMode,
  type WorkerKeepAlivePolicy,
  WorkerSessionScoped,
  ZeroCopy
} from './decorators';
export { WorkerCrashedError, WorkerSessionLimitError, WorkerUnavailableError } from './errors';
export {
  type AllocatedWorkerBuffer,
  type ArenaByteSlice,
  BinaryArena,
  BinaryArenaReader,
  createWorkerBuffer,
  type ExtractTransferablesOptions,
  extractTransferables,
  StringTable,
  type Transfer,
  transfer,
  type WorkerBufferOptions
} from './memory';
export {
  adaptWorkerEndpoint,
  isWorkerWireFrame,
  type NormalizedWorkerEndpoint,
  type WorkerCallFrame,
  type WorkerEndpointLike,
  type WorkerInputCompleteFrame,
  type WorkerInputErrorFrame,
  type WorkerInputNextFrame,
  type WorkerOutputCompleteFrame,
  type WorkerOutputErrorFrame,
  type WorkerOutputNextFrame,
  type WorkerSessionDisposeFrame,
  type WorkerSessionOpenFrame,
  type WorkerStreamCancelFrame,
  type WorkerStreamOpenFrame,
  type WorkerWireFrame
} from './protocol';
export {
  decodeWirePayload,
  encodeWirePayload,
  getSerializableBeanTypeId,
  registerSerializableBean,
  registerValueCodec,
  type ValueCodec
} from './serialization';
export {
  attachWorkerHost,
  type WorkerHostScopeParent,
  type WorkerHostSubscription,
  type WorkerHostTargetBinding
} from './worker-host';
export {
  createRemoteSessionFactory,
  createRemoteWorkerClient,
  type ManagedRemoteSessionFactory,
  type RemoteWorkerClientHandle,
  type RemoteWorkerClientOptions,
  type WorkerClock
} from './worker-supervisor';
export {
  getWorkerFactoryOverride,
  isDirectWorkerBaseUrl,
  type ResolveWorkerScriptUrlOptions,
  resolveWorkerScriptUrl,
  useWorkerFactoryOverride,
  type WorkerFactory,
  type WorkerFactoryOverrideHandle,
  type WorkerSpawnContext
} from './worker-url';
