import vine from '@vinejs/vine'
import type { MultipartFile } from '@adonisjs/bodyparser/types'
import { ObjectResponseTypeError } from '#class/objects'

/**
 * Shared rule for file names, applied to uploaded files (via their clientName,
 * since vine.file() has no option to validate the name) and to the 'name'
 * field of updateInfoValidator. It trims the name and enforces a length
 * between 1 and 255 characters.
 */
export const fileNameValidator = vine.createRule((value, _options, field) => {
  const rawName =
    typeof value === 'string' ? value : (value as MultipartFile | undefined)?.clientName
  if (typeof rawName !== 'string') return
  const name = rawName.trim()
  if (name.length === 0) {
    field.report(ObjectResponseTypeError.FilenameEmpty, 'fileNameValidator', field)
  } else if (name.length > 255) {
    field.report(ObjectResponseTypeError.FileNameTooLong, 'fileNameValidator', field)
  } else if (typeof value === 'string' && name !== rawName) {
    field.mutate(name, field)
  }
})

/**
 * Validator for a single file
 */
export const fileSchema = vine
  .file({
    size: '5mb',
    extnames: ['txt', 'pdf', 'md', 'tex', 'png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'webp'],
  })
  .use(fileNameValidator())

/**
 * Validator to use before writing to DB a file
 */
export const FileValidator = vine.create({
  file: fileSchema,
})

/**
 * Validator to use before writing to DB multiple files
 */
export const FilesValidator = vine.create({
  files: vine.array(fileSchema).maxLength(10), // Max 10 files at once
})

/**
 * Validator for search access-objects-controller
 */
export const searchFilesValidator = vine.create({
  files: vine.array(vine.string().use(fileNameValidator())).minLength(1),
})

/**
 * Validator for the optional search query ?q=
 * '*' is the only accepted wildcard, LIKE wildcards '%', '_' and the
 * escape character '\' are rejected
 */
export const searchQueryValidator = vine.create({
  q: vine
    .string()
    .trim()
    .maxLength(100)
    .regex(/^[^%_\\]*$/)
    .optional(),
})

/**
 * Validator for bulk delete: the list of file ids (names) to delete
 */
export const destroyFilesValidator = vine.create({
  ids: vine.array(vine.string().use(fileNameValidator())).minLength(1),
})

/**
 * Validator to partially update an object info (PATCH /:id)
 * 'visibility' is optional and defaults to 'private' in the controller
 * 'name' is optional: when present, the object is renamed (in DB and on the disk)
 */
export const updateInfoValidator = vine.create({
  visibility: vine.enum(['public', 'private', 'shared']).optional(),
  name: vine.string().use(fileNameValidator()).optional(),
})
