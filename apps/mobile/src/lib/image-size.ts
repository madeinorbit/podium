import { Image, Platform } from 'react-native'

/** RN 0.86 supports Promises; RN-web 0.21 still requires success/failure callbacks. */
export function readImageSize(uri: string, headers?: Record<string, string>) {
  return new Promise<{ width: number; height: number }>((resolve, reject) => {
    const success = (width: number, height: number) => resolve({ width, height })
    // Browser images use the page cookie. RN-web has no getSizeWithHeaders.
    if (headers && Platform.OS !== 'web') Image.getSizeWithHeaders(uri, headers, success, reject)
    else Image.getSize(uri, success, reject)
  })
}
