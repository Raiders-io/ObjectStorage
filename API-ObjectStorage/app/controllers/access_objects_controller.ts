import type { HttpContext } from '@adonisjs/core/http'
import {
  FilesValidator,
  FileValidator,
  destroyFilesValidator,
  searchFilesValidator,
  searchQueryValidator,
  updateInfoValidator,
} from '#validators/file'
import Object from '#models/object'
import { StorageObjectUploadStatus, StorageObjectVisibility } from '#enums/storage_objects'
import {
  QuotaVerifyForUpdate,
  QuotaTryToUpload,
  QuotaTryToUpdate,
  QuotaTryToDelete,
} from '#services/quota'
import {
  ObjectResponseType,
  ObjectResponseTypeSuccess,
  ObjectResponseTypeError,
  type ObjectError,
  type ObjectSuccess,
} from '#class/objects'
import { getDisk, diskName, calculatePrefix } from '#services/disk'

import { QuotaError } from '#class/quota'
import { sanitizeFilename, sanitizeUserId, searchToIlikePattern } from '#services/sanitize_utils'
import { mime } from '@adonisjs/core/http/helpers'
import {
  downloadLogic,
  searchLogic,
  changeVisibility,
  renameObject,
} from '#services/access_object_service'
import { publish } from '@yosone/broker'
import type {
  ObjectFileCreatedEvent,
  ObjectFileDeletedEvent,
  ObjectFileUpdatedEvent,
} from '#validators/event'

export default class AccessObjectsController {
  async index({
    request,
    response,
  }: HttpContext): Promise<
    { message: string; objects: any } | { __response: string; __status: number }
  > {
    const userId = request.ctx?.userId || ''
    if (!userId || userId === '') throw new Error('User ID not found in context')

    const page = request.input('page', 1)
    let limit = request.input('limit', 10)
    if (limit < 0) limit = 1
    else if (limit > 100) limit = 100

    const payload = await request.validateUsing(searchQueryValidator)
    const search = payload.q
    try {
      let query = Object.query().where('owner_id', userId)
      if (search) query = query.where('name', 'ilike', `%${searchToIlikePattern(search)}%`)
      const result = await query
        .select('name', 'size_bytes', 'mime_type', 'visibility', 'created_at')
        .orderBy('created_at', 'desc')
        .paginate(page, limit)
      if (!result) throw new Error('Index Query')
      return { message: ObjectResponseTypeSuccess.IndexSuccess, objects: result }
    } catch (error) {
      return response.badRequest(ObjectResponseTypeError.IndexError)
    }
  }

  async store({
    request,
    response,
    logger,
  }: HttpContext): Promise<
    { objects: (ObjectError | ObjectSuccess)[] } | { __response: string; __status: number }
  > {
    const userId = request.ctx?.userId || ''
    if (!userId || userId === '') throw new Error('User ID not found in context')

    const payload = await request.validateUsing(FilesValidator)

    if (!payload || payload?.files?.length === 0) {
      return response.badRequest(ObjectResponseTypeError.NoFileProvided)
    }

    const objects = new ObjectResponseType()

    // Sanitize and compute paths once, in file order, then check
    // existing keys in a single query instead of one per file (N+1)
    const entries = payload.files.map((file) => {
      const fileName = sanitizeFilename(file.clientName)
      if (fileName === undefined) return { file, fileName: undefined, s3Path: undefined }
      return { file, fileName, s3Path: calculatePrefix(userId, fileName) }
    })
    const candidatePaths = entries
      .map((entry) => entry.s3Path)
      .filter((path): path is string => path !== undefined)
    const existingKeys = new Set<string>()
    if (candidatePaths.length > 0) {
      const rows = await Object.query()
        .where('owner_id', userId)
        .whereIn('key', candidatePaths)
        .select('key')
        .pojo<{ key: string }>()
      for (const row of rows) existingKeys.add(row.key)
    }
    const pendingKeys = new Set<string>()

    for (const { file, fileName, s3Path } of entries) {
      if (s3Path === undefined || fileName === undefined) {
        if (payload.files.length === 1)
          return response.badRequest(ObjectResponseTypeError.InvalidFilename)
        objects.addError({ key: file.clientName, error: ObjectResponseTypeError.NoFileID })
        continue
      }

      if (existingKeys.has(s3Path) || pendingKeys.has(s3Path) || (await getDisk().exists(s3Path))) {
        objects.addError({ key: s3Path, error: ObjectResponseTypeError.UploadAlreadyExists })
        continue
      }
      pendingKeys.add(s3Path)

      try {
        await QuotaTryToUpload(userId, BigInt(file.size))
      } catch (error) {
        objects.addError({ key: fileName, error: QuotaError.NoUploadRemaining })
        logger.error({ userId }, 'QuotaTryToUpload failed: %s', (error as Error).message)
        continue
      }

      const fileSave = await Object.create({
        ownerId: userId,
        key: s3Path,
        name: fileName,
        sizeBytes: file.size,
        mimeType: mime.lookup(fileName) || file.type || 'application/octet-stream',
        visibility: StorageObjectVisibility.private,
        status: StorageObjectUploadStatus.uploading,
      })
      if (!fileSave) {
        objects.addError({ key: s3Path, error: ObjectResponseTypeError.FailedToSaveFile })
        continue
      }
      try {
        await file.moveToDisk(s3Path, diskName)
        await Object.query().where('owner_id', userId).where('key', s3Path).update({
          status: StorageObjectUploadStatus.complete,
        })
      } catch (error) {
        await Object.query().where('owner_id', userId).where('key', s3Path).delete()
        objects.addError({ key: s3Path, error: ObjectResponseTypeError.UploadError })
        continue
      }
      objects.addSuccess({ key: s3Path, message: ObjectResponseTypeSuccess.UploadSuccess })
      const event: ObjectFileCreatedEvent = {
        type: 'object.file.created',
        payload: { userId: userId, filename: fileName },
      }
      publish('object.events', event)
    }
    if (objects.length === 0) {
      return response.internalServerError(ObjectResponseTypeError.UploadError)
    }
    if (objects.length === 1 && objects.get()[0].key && 'error' in objects.get()[0]) {
      return response.badRequest((objects.get()[0] as ObjectError).error)
    }
    return { objects: objects.get() }
  }

  async show({ params, request, response }: HttpContext) {
    const userId = request.ctx?.userId || ''
    try {
      return await downloadLogic(userId, userId, params.id, false, request, response)
    } catch (error) {
      return response.badRequest(error)
    }
  }

  async preview({ params, request, response }: HttpContext) {
    const userId = request.ctx?.userId || ''
    try {
      return await downloadLogic(userId, userId, params.id, true, request, response)
    } catch (error) {
      return response.badRequest(error)
    }
  }

  async update({ params, request, response, logger }: HttpContext) {
    const userId = request.ctx?.userId || ''
    if (!userId || userId === '') throw new Error('User ID not found in context')

    const payload = await request.validateUsing(FileValidator)

    const filename = sanitizeFilename(params.id)

    if (!payload || !payload.file) {
      return response.badRequest({
        key: filename,
        error: ObjectResponseTypeError.NoFileProvided,
      })
    }

    if (filename === undefined) {
      return response.badRequest({
        key: filename,
        error: ObjectResponseTypeError.NoFileID,
      })
    }

    if (filename !== payload.file.clientName) {
      return response.badRequest({
        key: filename,
        error: ObjectResponseTypeError.FileNameMismatch,
      })
    }
    const file = payload.file
    try {
      await QuotaVerifyForUpdate(userId, BigInt(file.size))
    } catch (error) {
      logger.error({ userId }, 'QuotaVerifyForUpdate failed: %s', (error as Error).message)
      return response.badRequest({
        key: filename,
        error: QuotaError.NoUpdateRemaining,
      })
    }

    const prefix = calculatePrefix(userId, filename)
    const query = await Object.query()
      .select('size_bytes')
      .where('owner_id', userId)
      .where('key', prefix)
      .first()
    if (!query || !(await getDisk().exists(prefix))) {
      return response.notFound({
        key: filename,
        error: ObjectResponseTypeError.NotFound,
      })
    }
    await QuotaTryToUpdate(userId, BigInt(file.size), BigInt(query.sizeBytes))
    await Object.query()
      .where('owner_id', userId)
      .where('key', prefix)
      .update({
        sizeBytes: file.size,
        mimeType: mime.lookup(filename) || file.type || 'application/octet-stream',
        updatedAt: new Date(),
      })

    await file.moveToDisk(prefix, diskName)

    const event: ObjectFileUpdatedEvent = {
      type: 'object.file.updated',
      payload: { userId: userId, filename: file.clientName },
    }
    publish('object.events', event)
    return {
      key: filename,
      message: ObjectResponseTypeSuccess.UpdateSuccess,
    }
  }

  async updateMany({ request, response, logger }: HttpContext) {
    const userId = request.ctx?.userId || ''
    if (!userId || userId === '') throw new Error('User ID not found in context')

    const payload = await request.validateUsing(FilesValidator)

    if (!payload || payload.files.length === 0) {
      return response.badRequest({
        key: 'files[]',
        error: ObjectResponseTypeError.NoFileProvided,
      })
    }

    const objects = new ObjectResponseType()

    for (const file of payload.files) {
      const filename = sanitizeFilename(file.clientName)
      if (filename === undefined) {
        return response.badRequest({
          key: file.clientName,
          error: ObjectResponseTypeError.NoFileID,
        })
      }
      try {
        await QuotaVerifyForUpdate(userId, BigInt(file.size))
      } catch (error) {
        objects.addError({ key: filename, error: QuotaError.NoUpdateRemaining })
        logger.error({ userId }, 'QuotaVerifyForUpdate failed: %s', (error as Error).message)
        continue
      }

      const prefix = calculatePrefix(userId, filename)
      const query = await Object.query()
        .select('size_bytes')
        .where('owner_id', userId)
        .where('key', prefix)
        .first()
      if (!query || !(await getDisk().exists(prefix))) {
        objects.addError({ key: filename, error: ObjectResponseTypeError.NotFound })
        continue
      }
      await QuotaTryToUpdate(userId, BigInt(file.size), BigInt(query.sizeBytes))
      await Object.query()
        .where('owner_id', userId)
        .where('key', prefix)
        .update({
          sizeBytes: file.size,
          mimeType: mime.lookup(filename) || file.type || 'application/octet-stream',
          updatedAt: new Date(),
        })
      const event: ObjectFileUpdatedEvent = {
        type: 'object.file.updated',
        payload: { userId: userId, filename: file.clientName },
      }
      publish('object.events', event)

      await file.moveToDisk(prefix, diskName)
      objects.addSuccess({ key: filename, message: ObjectResponseTypeSuccess.UpdateSuccess })
    }

    return { objects: objects.get() }
  }

  async destroy({ params, request, response, logger }: HttpContext) {
    const userId = request.ctx?.userId || ''
    if (!userId || userId === '') throw new Error('User ID not found in context')

    const filename = sanitizeFilename(params.id)
    if (filename === undefined) {
      return response.badRequest({
        key: 'file',
        error: ObjectResponseTypeError.NoFileID,
      })
    }

    const prefix = calculatePrefix(userId, filename)
    const query = await Object.query().where('owner_id', userId).where('key', prefix).first()
    if (!query || !(await getDisk().exists(prefix))) {
      return response.notFound({
        key: filename,
        error: ObjectResponseTypeError.NotFound,
      })
    }
    try {
      await QuotaTryToDelete(userId, BigInt(query.sizeBytes))
    } catch (error) {
      logger.error({ userId }, 'QuotaTryToDelete failed: %s', (error as Error).message)
      return response.badRequest(QuotaError.QuotaDeleteFailed)
    }
    await getDisk().delete(prefix)
    await Object.query().where('owner_id', userId).where('key', prefix).delete()
    const event: ObjectFileDeletedEvent = {
      type: 'object.file.deleted',
      payload: { userId: userId, filename: filename },
    }
    publish('object.events', event)
    return response.noContent({
      key: filename,
      message: ObjectResponseTypeSuccess.DeleteSuccess,
    })
  }

  async destroyMany({ request, response, logger }: HttpContext) {
    const userId = request.ctx?.userId || ''
    if (!userId || userId === '') throw new Error('User ID not found in context')

    const payload = await request.validateUsing(destroyFilesValidator)
    const ids = payload.ids

    const objects = new ObjectResponseType()

    for (const id of ids) {
      const filename = sanitizeFilename(id)

      if (filename === undefined) {
        objects.addError({ key: id, error: ObjectResponseTypeError.InvalidFilename })
        continue
      }

      const prefix = calculatePrefix(userId, filename)
      const query = await Object.query().where('owner_id', userId).where('key', prefix).first()
      if (!query || !(await getDisk().exists(prefix))) {
        objects.addError({ key: filename, error: ObjectResponseTypeError.NotFound })
        continue
      }

      try {
        await QuotaTryToDelete(userId, BigInt(query.sizeBytes))
      } catch (error) {
        logger.error({ userId }, 'QuotaTryToDelete failed: %s', (error as Error).message)
        return response.badRequest({
          key: 'ids',
          error: QuotaError.QuotaDeleteFailed,
        })
      }

      await getDisk().delete(prefix)
      await Object.query().where('owner_id', userId).where('key', prefix).delete()
      objects.addSuccess({ key: filename, message: ObjectResponseTypeSuccess.DeleteSuccess })
      const event: ObjectFileDeletedEvent = {
        type: 'object.file.deleted',
        payload: { userId: userId, filename: filename },
      }
      publish('object.events', event)
    }

    return { objects: objects.get() }
  }

  async updateInfo({ params, request, response }: HttpContext) {
    const userId = request.ctx?.userId || ''
    if (!userId || userId === '') throw new Error('User ID not found in context')

    if (params.id === undefined) {
      return response.badRequest({ key: 'file?', error: ObjectResponseTypeError.NoFileID })
    }
    const payload = await request.validateUsing(updateInfoValidator)
    const hasName = typeof payload.name === 'string' && payload.name.length > 0
    const hasVisibility = payload.visibility !== undefined
    if (!hasName && !hasVisibility) {
      return response.badRequest({
        key: params.id,
        error: ObjectResponseTypeError.NoUpdateFieldProvided,
      })
    }
    try {
      if (hasName) {
        const visibilityState = hasVisibility
          ? (payload.visibility as StorageObjectVisibility)
          : undefined
        return await renameObject(userId, params.id, payload.name!, visibilityState)
      }
      const visibilityState = (payload.visibility ??
        StorageObjectVisibility.private) as StorageObjectVisibility
      return await changeVisibility(userId, params.id, visibilityState)
    } catch (e) {
      if (e instanceof Error && e.message in ObjectResponseTypeError) {
        return response.badRequest({ key: params.id, error: e })
      }
      return response.badRequest({ key: params.id, error: ObjectResponseTypeError.IndexError })
    }
  }

  // Special routes for Accessing objects from other users
  async indexFrom({ params, request, response }: HttpContext) {
    const userId = request.ctx?.userId || ''
    if (!userId || userId === '') throw new Error('User ID not found in context')

    if (!params.userid) {
      return response.badRequest({
        key: 'userid',
        error: ObjectResponseTypeError.InvalidUserID,
      })
    }
    const targetUser = sanitizeUserId(params.userid)
    if (targetUser === undefined) {
      return response.badRequest({
        key: 'userid',
        error: ObjectResponseTypeError.InvalidUserID,
      })
    }
    const page = request.input('page', 1)
    let limit = request.input('limit', 10)
    if (limit < 0) limit = 1
    else if (limit > 100) limit = 100
    const payload = await request.validateUsing(searchQueryValidator)
    const search = payload.q
    try {
      let query = Object.query().where('owner_id', targetUser)
      if (search) query = query.where('name', 'ilike', `%${searchToIlikePattern(search)}%`)
      const result = await query
        .where('visibility', StorageObjectVisibility.public)
        .select('name', 'size_bytes', 'mime_type', 'visibility', 'created_at')
        .orderBy('created_at', 'desc')
        .paginate(page, limit)
      return { message: ObjectResponseTypeSuccess.IndexSuccess, objects: result }
    } catch (error) {
      return response.badRequest({ key: targetUser, error: ObjectResponseTypeError.IndexError })
    }
  }

  async showFrom({ params, request, response }: HttpContext) {
    const userId = request.ctx?.userId || ''
    if (!userId || userId === '') throw new Error('User ID not found in context')

    if (!params.userid || !params.id) {
      return response.badRequest({
        key: 'userid',
        error: ObjectResponseTypeError.InvalidUserID,
      })
    }
    const targetUser = sanitizeUserId(params.userid)
    if (targetUser === undefined) {
      return response.badRequest({
        key: 'userid',
        error: ObjectResponseTypeError.InvalidUserID,
      })
    }
    try {
      return await downloadLogic(
        request.ctx?.userId || '',
        targetUser,
        params.id,
        false,
        request,
        response
      )
    } catch (error) {
      return response.badRequest(error)
    }
  }
  async previewFrom({ params, request, response }: HttpContext) {
    const userId = request.ctx?.userId || ''
    if (!userId || userId === '') throw new Error('User ID not found in context')

    let targetUser: string | undefined
    if (params.userid) targetUser = sanitizeUserId(params.userid)
    if (!params.userid || !params.id || targetUser === undefined) {
      return response.badRequest({
        key: 'userid',
        error: ObjectResponseTypeError.InvalidUserID,
      })
    }
    try {
      return await downloadLogic(
        request.ctx?.userId || '',
        targetUser,
        params.id,
        true,
        request,
        response
      )
    } catch (error) {
      return response.badRequest(error)
    }
  }

  async search({ request, response }: HttpContext) {
    const userId = request.ctx?.userId || ''
    if (!userId || userId === '') throw new Error('User ID not found in context')
    const payload = await request.validateUsing(searchFilesValidator)
    if (!payload || payload?.files?.length === 0)
      return response.badRequest(ObjectResponseTypeError.NoFileProvided)
    const requestedFiles = payload?.files
    try {
      return await searchLogic(userId, userId, requestedFiles)
    } catch (error) {
      return response.badRequest(error)
    }
  }

  async searchFrom({ params, request, response }: HttpContext) {
    const userId = request.ctx?.userId || ''
    if (!userId || userId === '') throw new Error('User ID not found in context')
    const payload = await request.validateUsing(searchFilesValidator)
    if (!payload || payload?.files?.length === 0)
      return response.badRequest(ObjectResponseTypeError.NoFileProvided)
    const requestedFiles = payload?.files
    let targetUser: string | undefined
    if (params.userid) targetUser = sanitizeUserId(params.userid)
    if (!params.userid || targetUser === undefined) {
      return response.badRequest({
        key: 'userid',
        error: ObjectResponseTypeError.InvalidUserID,
      })
    }
    try {
      return await searchLogic(userId, targetUser, requestedFiles)
    } catch (error) {
      return response.badRequest(error)
    }
  }
}
