import { TRANSFER_FAILURE_CODES, type TransferFailureCode } from './types'

export class ServerTransferError extends Error {
  constructor(
    readonly code: TransferFailureCode,
    message: string,
  ) {
    super(message)
    this.name = 'ServerTransferError'
  }
}

export const transferFailure = (code: TransferFailureCode, message: string): ServerTransferError =>
  new ServerTransferError(code, message)

export { TRANSFER_FAILURE_CODES }
