export type {
  StorageAdapter,
  FileMetadata,
  UploadOptions,
  StreamUploadOptions,
  UploadResult,
  PresignedUrlOptions,
  PresignedUploadResult,
  LocalStorageConfig,
  S3StorageConfig,
  StorageConfig,
  StoredObjectInfo,
  ListObjectsOptions,
  ListObjectsResult,
  MultipartPart,
  MultipartLimits,
  MultipartStorageAdapter,
} from "./types";

export {
  setGlobalStorage,
  getGlobalStorage,
  hasGlobalStorage,
  clearGlobalStorage,
  supportsMultipart,
  readObjectHead,
} from "./types";

export { createByteLimitStream, streamBodyCapped, readBodyCapped } from "./http";
export type { StreamedBody } from "./http";

export {
  sniffContentType,
  resolveContentType,
  isActiveContentType,
  SNIFF_BYTES,
} from "./sniff";
export type {
  ContentSniffingPolicy,
  SniffResult,
  SniffFamily,
  ContentTypeDecision,
} from "./sniff";

export {
  drainBlobDeletions,
  sweepOrphanedBlobs,
  runStorageMaintenance,
  startStorageMaintenance,
  stopStorageMaintenance,
  defineStorageMaintenanceTask,
  getBlobDeletionStats,
} from "./cleanup";
export type {
  BlobDeletionConfig,
  BlobDeletionDrainResult,
  SweepOptions,
  SweepResult,
  StorageMaintenanceOptions,
} from "./cleanup";

export type { ResumableUploadConfig } from "./resumable";

export { MemoryStorageAdapter, createMemoryStorage } from "./memory";

export { LocalStorageAdapter, createLocalStorage } from "./local";

export { S3StorageAdapter, createS3Storage } from "./s3";

export { createR2Adapter, R2BindingAdapter, R2S3Adapter } from "./r2";
export type {
  R2StorageConfig,
  R2S3Config,
  R2BindingConfig,
  R2Bucket,
  R2MultipartUpload,
} from "./r2";

export { validateUpload } from "./validation";
export type {
  UploadValidationOptions,
  UploadValidationInput,
} from "./validation";

export { useFileResource } from "./resource";
export type {
  FileRecord,
  FileTableSchema,
  FileResourceConfig,
} from "./resource";

import { StorageAdapter, StorageConfig, setGlobalStorage } from "./types";
import { createMemoryStorage } from "./memory";
import { createLocalStorage } from "./local";
import { createS3Storage } from "./s3";
import { createR2Adapter, type R2StorageConfig } from "./r2";

export const createStorage = (config: StorageConfig): StorageAdapter => {
  switch (config.type) {
    case "memory":
      return createMemoryStorage();
    case "local":
      if (!config.local) {
        throw new Error("Local storage configuration required when type is 'local'");
      }
      return createLocalStorage(config.local);
    case "s3":
      if (!config.s3) {
        throw new Error("S3 storage configuration required when type is 's3'");
      }
      return createS3Storage(config.s3);
    case "r2":
      if (!config.r2) {
        throw new Error("R2 storage configuration required when type is 'r2'");
      }
      return createR2Adapter(config.r2 as R2StorageConfig);
    default:
      throw new Error(`Unknown storage type: ${(config as StorageConfig).type}`);
  }
};

export const initializeStorage = (config: StorageConfig): StorageAdapter => {
  const storage = createStorage(config);
  setGlobalStorage(storage);
  return storage;
};
