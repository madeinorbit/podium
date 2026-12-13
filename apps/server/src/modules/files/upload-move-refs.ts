import { NO_PAYLOAD } from '../jobs/kinds'

export const UPLOAD_MOVE = {
  kind: 'files.upload-move',
  lane: 'worker',
  payload: NO_PAYLOAD,
} as const

export const UPLOAD_MOVE_WAIT_MS = 20_000
export const UPLOAD_MOVE_UNAVAILABLE =
  'this attachment is no longer available; attach the file again'
export const UPLOAD_MOVE_TIMEOUT = 'The file could not be attached yet. Try again.'
