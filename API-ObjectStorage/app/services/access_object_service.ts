import Object from '#models/object'
import Quota from '#models/quota'
import { QuotaTryToDownload } from '#services/quota'
import { QuotaError } from '#class/quota'
import { calculatePrefix, getDisk } from '#services/disk'
import { sanitizeFilename } from '#services/sanitize_utils'
import { StorageObjectUploadStatus, StorageObjectVisibility } from '#enums/storage_objects'
import { type HttpContext } from '@adonisjs/core/http'
import {
  ObjectResponseTypeError,
  ObjectResponseTypeSuccess,
  type ObjectSuccess,
} from '#class/objects'
import { publish } from '@yosone/broker'
import logger from '@adonisjs/core/services/logger'
import {
  type ObjectFileRenamedEvent,
  type ObjectFileVisibilityUpdatedEvent,
} from '#validators/event'

export async function indexAll(
  userId: string
): Promise<{ status: string; objects: any; quota: any } | { status: string; message: string }> {
  if (!userId || userId === '') throw new Error('User ID not found in context')

  try {
    const objectResponse = await Object.query()
      .where('owner_id', userId)
      .select('key', 'name', 'size_bytes', 'mime_type', 'visibility', 'created_at')
      .orderBy('created_at', 'desc')
    const quotaResponse = await Quota.query()
      .select(
        'storage_bytes',
        'storage_bytes_limit',
        'object_count',
        'object_count_limit',
        'download_count',
        'download_count_limit',
        'upload_count',
        'upload_count_limit',
        'download_count_reset_at',
        'upload_count_reset_at',
        'updated_at'
      )
      .where('user_id', userId)
      .first()
    return {
      status: objectResponse && quotaResponse ? 'ok' : 'error',
      objects: objectResponse,
      quota: quotaResponse,
    }
  } catch (error) {
    return {
      status: 'error',
      message: 'Error retrieving data',
    }
  }
}

export async function deleteAllObjectsForUser(
  userId: string
): Promise<{ status: string; objects: string; quota: string }> {
  if (!userId || userId === '') throw new Error('User ID not found in context')

  let objectResponse
  try {
    objectResponse = await Object.query().where('owner_id', userId).delete()
  } catch (error) {}
  let quotaResponse
  try {
    quotaResponse = await Quota.query().where('user_id', userId).delete()
  } catch (error) {}
  const prefix = calculatePrefix(userId)
  await getDisk().deleteAll(prefix)
  const res = {
    status: objectResponse && quotaResponse ? 'ok' : 'error',
    objects: 'Deleted',
    quota: 'Deleted',
  }
  return res
}
function etagMatches(headerValue: string, etag: string): boolean {
  const weakEtag = (value: string) => value.replace(/^W\//, '')
  const candidates = headerValue.match(/(?:W\/)?"[^"]*"|\*/g) ?? []
  return candidates.some((candidate) => candidate === '*' || weakEtag(candidate) === weakEtag(etag))
}

export const downloadLogic = async (
  userId: string,
  targetUserId: string,
  objectId: string,
  wantInline: boolean,
  request: HttpContext['request'],
  response: HttpContext['response']
) => {
  if (!userId || userId === '') throw new Error('User ID not found in context')
  if (!targetUserId || targetUserId === '') throw new Error('Target User ID not found in context')

  const filename = sanitizeFilename(objectId)
  if (filename === undefined) throw new Error(ObjectResponseTypeError.InvalidFilename)
  const prefix = calculatePrefix(targetUserId, filename)

  const query = Object.query()
    .where('owner_id', targetUserId)
    .where('key', prefix)
    .where('status', StorageObjectUploadStatus.complete)
  if (targetUserId !== userId) query.where('visibility', StorageObjectVisibility.public)

  const object = await query.first()
  if (!object) {
    return response.notFound({ key: filename, error: ObjectResponseTypeError.NotFound })
  }

  const updatedAtMs = object.updatedAt ? object.updatedAt.toMillis() : 0
  const etag = `W/"${object.id}-${object.sizeBytes}-${updatedAtMs}"`
  response.header('ETag', etag)
  response.header('Cache-Control', 'private, no-cache')
  response.header('Vary', 'Authorization')

  const ifNoneMatch = request.header('if-none-match')
  if (ifNoneMatch && etagMatches(ifNoneMatch, etag)) {
    return response.notModified()
  }

  try {
    await QuotaTryToDownload(userId)
  } catch (error) {
    logger.error({ userId }, 'QuotaTryToDownload failed: %s', (error as Error).message)
    throw new Error(QuotaError.NoDownloadRemaining)
  }

  const stream = await getDisk().getStream(prefix)
  if (wantInline) {
    response.header('Content-Disposition', 'inline')
    response.header('Content-Type', object.mimeType)
  } else {
    response.header('Content-Disposition', `attachment; filename="${filename}"`)
    response.header('Content-Type', 'application/octet-stream')
  }
  return response.stream(stream)
}

export const searchLogic = async (
  userId: string,
  targetUserId: string,
  filenameArray: string[]
) => {
  if (!userId || userId === '') throw new Error('User ID not found in context')

  if (!targetUserId || targetUserId === '') throw new Error('Target User ID not found in context')

  const keyToFilename = new Map<string, string>()
  for (const file of filenameArray) {
    const filename = sanitizeFilename(file)
    if (filename !== undefined) {
      const prefix = calculatePrefix(targetUserId, filename)
      keyToFilename.set(prefix, filename)
    } else {
      throw new Error(ObjectResponseTypeError.InvalidFilename)
    }
  }
  const sanitizedFiles = [...keyToFilename.keys()]
  try {
    let result: { key: string }[] | null = null

    if (targetUserId !== userId)
      result = await Object.query()
        .where('owner_id', targetUserId)
        .where('visibility', StorageObjectVisibility.public)
        .whereIn('key', sanitizedFiles)
        .select('key')
        .pojo<{ key: string }>()
    else
      result = await Object.query()
        .where('owner_id', userId)
        .whereIn('key', sanitizedFiles)
        .select('key')
        .pojo<{ key: string }>()
    if (!result) throw new Error('Index Query')
    const foundKeys = new Set(result.map((r) => r.key))
    return {
      found: sanitizedFiles.filter((k) => foundKeys.has(k)).map((k) => keyToFilename.get(k)!),
      notfound: sanitizedFiles.filter((k) => !foundKeys.has(k)).map((k) => keyToFilename.get(k)!),
    }
  } catch (error) {
    throw new Error(ObjectResponseTypeError.IndexError)
  }
}

export async function changeVisibility(
  userId: string,
  rawFilename: string,
  visibilityState: StorageObjectVisibility
): Promise<ObjectSuccess> {
  const filename = sanitizeFilename(rawFilename)
  if (filename === undefined) {
    throw new Error(ObjectResponseTypeError.InvalidFilename)
  }
  if (!visibilityState || !(visibilityState in StorageObjectVisibility)) {
    throw new Error(ObjectResponseTypeError.InvalidVisibilityState)
  }
  const prefix = calculatePrefix(userId, filename)
  try {
    const result = await Object.query()
      .where('owner_id', userId)
      .where('key', prefix)
      .update({ visibility: visibilityState })
    const event: ObjectFileVisibilityUpdatedEvent = {
      type: 'object.file.visibility.updated',
      payload: {
        userId: userId,
        filename: filename,
        visibility: visibilityState,
      },
    }
    publish('object.events', event)
    if (result.length > 0 && result[0] > 0) {
      return {
        key: filename,
        message: ObjectResponseTypeSuccess.UpdateVisibilitySuccess,
      }
    }
    throw new Error(ObjectResponseTypeError.IndexError)
  } catch (e) {
    if (e instanceof Error && e.message in ObjectResponseTypeError) {
      throw new Error(e.message)
    }
    throw new Error(ObjectResponseTypeError.IndexError)
  }
}

export async function renameObject(
  userId: string,
  rawFilename: string,
  rawNewName: string,
  visibilityState?: StorageObjectVisibility
): Promise<ObjectSuccess> {
  const filename = sanitizeFilename(rawFilename)
  if (filename === undefined) throw new Error(ObjectResponseTypeError.InvalidFilename)
  const newName = sanitizeFilename(rawNewName)
  if (newName === undefined) throw new Error(ObjectResponseTypeError.InvalidFilename)
  if (visibilityState && !(visibilityState in StorageObjectVisibility)) {
    throw new Error(ObjectResponseTypeError.InvalidVisibilityState)
  }

  const oldPrefix = calculatePrefix(userId, filename)
  const newPrefix = calculatePrefix(userId, newName)

  try {
    if (newName !== filename) {
      const existing = await Object.query()
        .where('owner_id', userId)
        .where('key', newPrefix)
        .select('key')
        .pojo<{ key: string }>()
      if (existing.length > 0) throw new Error(ObjectResponseTypeError.NameAlreadyExists)

      if (!(await getDisk().exists(oldPrefix))) {
        throw new Error(ObjectResponseTypeError.NotFound)
      }
      if (await getDisk().exists(newPrefix)) {
        throw new Error(ObjectResponseTypeError.NameAlreadyExists)
      }

      await getDisk().move(oldPrefix, newPrefix)
    }

    let renamed: boolean
    try {
      const result = await Object.query()
        .where('owner_id', userId)
        .where('key', oldPrefix)
        .update({
          key: newPrefix,
          name: newName,
          ...(visibilityState ? { visibility: visibilityState } : {}),
          updatedAt: new Date(),
        })
      renamed = result.length > 0 && result[0] > 0
    } catch {
      renamed = false
    }

    if (!renamed) {
      if (newName !== filename) await getDisk().move(newPrefix, oldPrefix)
      throw new Error(ObjectResponseTypeError.NotFound)
    }

    const event: ObjectFileRenamedEvent = {
      type: 'object.file.renamed',
      payload: {
        userId: userId,
        oldFilename: filename,
        newFilename: newName,
      },
    }
    publish('object.events', event)
    return {
      key: newName,
      message: ObjectResponseTypeSuccess.UpdateNameSuccess,
    }
  } catch (e) {
    if (e instanceof Error && e.message in ObjectResponseTypeError) {
      throw new Error(e.message)
    }
    throw new Error(ObjectResponseTypeError.RenameError)
  }
}
