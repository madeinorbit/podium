import Foundation
import PDFKit

/// Cancellation is checked between pages, before posting, and again on main.
/// An already-running PDFKit constructor cannot be interrupted safely.
final class PdfDocumentLoad {
  private let lock = NSLock()
  private var cancelled = false

  func cancel() {
    lock.lock()
    cancelled = true
    lock.unlock()
  }

  var isCancelled: Bool {
    lock.lock()
    defer { lock.unlock() }
    return cancelled
  }
}

struct PdfLoadFailure: Error {
  let message: String
}

/// PDFKit lazily parses page geometry when a document is installed. Prepare it
/// serially away from UI, then transfer exclusive document ownership to main.
/// A byte cap alone cannot bound continuous-layout work for tiny, long PDFs.
final class PdfDocumentLoader {
  static let shared = PdfDocumentLoader()
  static let maxBytes = 40 * 1024 * 1024
  static let maxPages = 2_000
  private let queue = DispatchQueue(label: "podium.pdf-prepare", qos: .userInitiated)

  @discardableResult
  func load(
    _ uri: String,
    completion: @escaping (Result<PDFDocument, PdfLoadFailure>) -> Void
  ) -> PdfDocumentLoad {
    let request = PdfDocumentLoad()
    queue.async {
      guard !request.isCancelled else { return }
      let result = autoreleasepool { self.prepare(uri, request: request) }
      guard !request.isCancelled, let result else { return }
      DispatchQueue.main.async {
        guard !request.isCancelled else { return }
        completion(result)
      }
    }
    return request
  }

  private func prepare(
    _ uri: String,
    request: PdfDocumentLoad
  ) -> Result<PDFDocument, PdfLoadFailure>? {
    dispatchPrecondition(condition: .notOnQueue(.main))
    guard let url = URL(string: uri), url.isFileURL,
      let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize
    else {
      return .failure(PdfLoadFailure(message: "This PDF could not be opened."))
    }
    guard size <= Self.maxBytes else {
      return .failure(PdfLoadFailure(message: "This PDF is over 40 MB — open it on a desktop."))
    }
    guard !request.isCancelled else { return nil }
    guard let document = PDFDocument(url: url), !document.isLocked, document.pageCount > 0 else {
      return .failure(PdfLoadFailure(message: "This PDF could not be opened."))
    }
    guard document.pageCount <= Self.maxPages else {
      return .failure(PdfLoadFailure(
        message: "This PDF has over \(Self.maxPages) pages — open it on a desktop."
      ))
    }
    for index in 0..<document.pageCount {
      guard !request.isCancelled else { return nil }
      autoreleasepool {
        let page = document.page(at: index)
        _ = page?.bounds(for: .cropBox)
        _ = page?.bounds(for: .mediaBox)
      }
    }
    return .success(document)
  }
}
