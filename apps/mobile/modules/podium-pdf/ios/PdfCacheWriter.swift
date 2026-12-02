import Foundation

/// File I/O is never performed on the JS caller or platform main. A small Data
/// argument bounds the bridge copy; one awaited append bounds queued work.
enum PdfCacheWriter {
  static let queue = DispatchQueue(label: "podium.pdf-cache", qos: .userInitiated)
  static let chunkBytes = 64 * 1024
  static let maxBytes = 40 * 1024 * 1024

  static func append(
    _ bytes: Data,
    to uri: String,
    cacheDirectory: URL? = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
  ) throws {
    dispatchPrecondition(condition: .onQueue(queue))
    guard let url = URL(string: uri), url.isFileURL, url.pathExtension == "pdf",
      url.lastPathComponent.hasPrefix("artifact-"),
      UUID(uuidString: String(url.deletingPathExtension().lastPathComponent.dropFirst(9))) != nil,
      let cache = cacheDirectory,
      url.resolvingSymlinksInPath().deletingLastPathComponent() == cache.resolvingSymlinksInPath(),
      try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true
    else {
      throw PdfCacheFailure.invalidFile
    }
    guard bytes.count <= chunkBytes else { throw PdfCacheFailure.oversizedChunk }
    // Never recreate a file deleted by a cancelled viewer. Closing each append
    // also leaves no native handles behind when a request or bridge disappears.
    let handle = try FileHandle(forWritingTo: url)
    defer { try? handle.close() }
    let size = try handle.seekToEnd()
    guard size <= maxBytes, bytes.count <= maxBytes - Int(size) else {
      throw PdfCacheFailure.tooLarge
    }
    try handle.write(contentsOf: bytes)
  }
}

private enum PdfCacheFailure: LocalizedError {
  case invalidFile, oversizedChunk, tooLarge

  var errorDescription: String? {
    switch self {
    case .invalidFile: return "This PDF cache file is no longer available."
    case .oversizedChunk: return "This PDF could not be prepared safely."
    case .tooLarge: return "This PDF is over 40 MB — open it on a desktop."
    }
  }
}
