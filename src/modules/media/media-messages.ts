// Broker message contract: the API (producer, via message_outbox) → the transcoding consumer (V3).
// Claim check: the message names the asset; the bytes stay in object storage. Changing a field is
// a contract change: bump schemaVersion and keep the consumer able to read the previous version
// while old messages may still be queued. V2 has no consumer: messages wait in `media.transcode`.

export const VIDEO_UPLOADED_ROUTING_KEY = "video.uploaded";

export interface VideoUploadedMessage {
  schemaVersion: 1;
  assetId: string;
  movieId: string;
  /** Object key of the uploaded source in the media bucket. */
  sourceKey: string;
  sizeBytes: number;
  /** As declared by the uploader — untrusted; V3 probes the file itself. */
  contentType: string;
}
