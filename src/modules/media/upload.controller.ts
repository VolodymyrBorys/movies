import type { Request, Response } from "express";
import { mediaConfig } from "../../config/media.ts";
import { AppError } from "../../utils/errors.ts";
import { unauthenticated } from "../auth/auth.middleware.ts";
import type { MovieIdParams } from "../movies/validation/movie-id-params.ts";
import { mediaAssetsRepository } from "./media-assets.repository.ts";
import { MediaStorageUnavailableError, createUploadStorage } from "./upload-storage.ts";
import { UploadService } from "./upload.service.ts";
import type { AssetIdParams, PartUrlsBody, StartUploadBody } from "./upload-validation.ts";

// V2 upload endpoints (admin, protect("admin") on every route). Responses are never cached.

const uploadService =
  mediaConfig?.uploads == null
    ? null
    : new UploadService(createUploadStorage(mediaConfig, mediaConfig.uploads), mediaAssetsRepository);

/** Retry-After for an unavailable object storage: short, the SDK already retried twice. */
const STORAGE_RETRY_AFTER_SECONDS = 2;

function service(): UploadService {
  if (uploadService === null) {
    throw new AppError("Video uploads are not configured", {
      code: "MEDIA_UPLOAD_NOT_CONFIGURED",
      statusCode: 503,
      expose: true,
    });
  }
  return uploadService;
}

function userId(res: Response): string {
  const user = res.locals.authUser;
  if (user === undefined) throw unauthenticated(); // protect() missing on the route: fail closed
  return user.id;
}

/** Object storage down → 503 with Retry-After (the client retries the same idempotent call). */
async function storageCall<T>(res: Response, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (error) {
    if (!(error instanceof MediaStorageUnavailableError)) throw error;
    res
      .set("Retry-After", String(STORAGE_RETRY_AFTER_SECONDS))
      .status(503)
      .json({ error: { code: "MEDIA_STORAGE_UNAVAILABLE", message: "Object storage is unavailable" } });
    return null;
  }
}

const uploadNotFound = { error: { code: "UPLOAD_NOT_FOUND", message: "Upload not found" } } as const;

async function loadAsset(res: Response) {
  const { assetId } = res.locals.validatedParams as AssetIdParams;
  return mediaAssetsRepository.get(assetId);
}

/** POST /v1/movies/:id/uploads → 201 new, 200 resumed, 409 another file in progress. */
export const startUpload = async (_req: Request, res: Response) => {
  const svc = service();
  const { id } = res.locals.validatedParams as MovieIdParams;
  const body = res.locals.validatedBody as StartUploadBody;
  const result = await storageCall(res, () => svc.start(id, userId(res), body));
  if (result === null) return;

  res.set("Cache-Control", "no-store");
  switch (result.kind) {
    case "started":
      res.status(201).json({ data: result.upload });
      return;
    case "resumed":
      res.status(200).json({ data: result.upload });
      return;
    case "conflict":
      res.status(409).json({
        error: {
          code: "UPLOAD_IN_PROGRESS",
          message: "Another file is being uploaded for this movie; abort it first",
        },
        data: result.upload,
      });
      return;
    case "movie_not_found":
      res.status(404).json({ error: { code: "MOVIE_NOT_FOUND", message: "Movie not found" } });
      return;
  }
};

/** GET /v1/media-uploads/:assetId — status + stored parts (resume after a reload). */
export const getUpload = async (_req: Request, res: Response) => {
  const svc = service();
  const asset = await loadAsset(res);
  if (asset === null) {
    res.status(404).json(uploadNotFound);
    return;
  }
  const status = await storageCall(res, () => svc.status(asset));
  if (status === null) return;
  res.set("Cache-Control", "no-store").status(200).json({ data: status });
};

/** POST /v1/media-uploads/:assetId/part-urls — presigned PUT per part (local signing, no S3 call). */
export const createPartUrls = async (_req: Request, res: Response) => {
  const svc = service();
  const asset = await loadAsset(res);
  if (asset === null) {
    res.status(404).json(uploadNotFound);
    return;
  }
  const { partNumbers } = res.locals.validatedBody as PartUrlsBody;
  const urls = await svc.partUrls(asset, partNumbers);
  if (urls === "not_active") {
    res.status(409).json({ error: { code: "UPLOAD_NOT_ACTIVE", message: `Upload is ${asset.status}` } });
    return;
  }
  if (urls === "out_of_range") {
    res.status(400).json({ error: { code: "PART_OUT_OF_RANGE", message: "Part number beyond the file" } });
    return;
  }
  // Bearer credentials until they expire: no-store, never logged.
  res.set("Cache-Control", "no-store").status(200).json({ data: { parts: urls } });
};

/** POST /v1/media-uploads/:assetId/complete — idempotent; 409 lists what is missing. */
export const completeUpload = async (_req: Request, res: Response) => {
  const svc = service();
  const { assetId } = res.locals.validatedParams as AssetIdParams;
  const result = await storageCall(res, () => svc.complete(assetId));
  if (result === null) return;

  res.set("Cache-Control", "no-store");
  switch (result.kind) {
    case "completed":
      res.status(200).json({ data: result.upload });
      return;
    case "incomplete":
      res.status(409).json({
        error: { code: "UPLOAD_INCOMPLETE", message: "Some parts are missing or have the wrong size" },
        data: { missingParts: result.missingParts, badParts: result.badParts },
      });
      return;
    case "not_found":
      res.status(404).json(uploadNotFound);
      return;
    case "not_active":
      res.status(409).json({
        error: { code: "UPLOAD_NOT_ACTIVE", message: `Upload is ${result.upload.status}` },
        data: result.upload,
      });
      return;
    case "lost":
      res.status(409).json({
        error: { code: "UPLOAD_LOST", message: "The upload expired or was aborted; start again" },
        data: result.upload,
      });
      return;
  }
};

/** DELETE /v1/media-uploads/:assetId — idempotent abort; 409 once uploaded. */
export const abortUpload = async (_req: Request, res: Response) => {
  const svc = service();
  const asset = await loadAsset(res);
  if (asset === null) {
    res.status(404).json(uploadNotFound);
    return;
  }
  const result = await storageCall(res, () => svc.abort(asset));
  if (result === null) return;
  if (result === "already_uploaded") {
    res.status(409).json({ error: { code: "UPLOAD_NOT_ACTIVE", message: "Upload already completed" } });
    return;
  }
  res.status(204).end();
};
