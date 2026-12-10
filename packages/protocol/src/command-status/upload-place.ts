import { defineCommandStatus } from './define'

/** A shell attachment publishes its name, type and size, never its bytes. */
export const uploadPlaceStatus = defineCommandStatus<
  { path?: string; error?: string },
  'too-large' | 'write-failed' | 'timed-out' | 'handoff-open' | 'not-uploaded'
>({
  kind: 'upload.place',
  title: 'Upload image',
  running: 'Uploading…',
  done: () => 'Uploaded',
  cancel: 'before-start',
  detail: (result) => (result.error ? [result.error] : undefined),
  reasons: {
    'too-large': 'The image is too large to attach (maximum 7.5 MiB).',
    'write-failed': '{machine} could not write the image. Try attaching it again.',
    'timed-out': '{machine} took too long; the image was not uploaded. Try attaching it again.',
    'handoff-open': 'The session is moving to another machine; try again when it is there',
    'not-uploaded': 'The image was not uploaded. Try attaching it again.',
  },
})
