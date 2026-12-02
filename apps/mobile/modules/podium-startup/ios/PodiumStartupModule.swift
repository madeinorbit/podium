import ExpoModulesCore
import Foundation
import os.log

/// No persisted state or account data. UIKit and JS use the same uptime clock.
@objc(PodiumStartupClock)
public final class PodiumStartupClock: NSObject {
  private static let log = OSLog(subsystem: "dev.podium.mobile", category: "startup")
  private static let lock = NSLock()
  private static var runtimeOrdinal = 0
  private static var eventCount = 0
  private static var observers: [NSObjectProtocol] = []

  @objc public static func mark(_ name: String) {
    lock.lock()
    eventCount += 1
    let sequence = eventCount
    lock.unlock()
    if name == "native.app-delegate.init" {
      for notification in ["RCTJavaScriptDidLoadNotification", "RCTContentDidAppearNotification"] {
        observers.append(NotificationCenter.default.addObserver(
          forName: Notification.Name(notification), object: nil, queue: nil
        ) { _ in mark(notification == "RCTJavaScriptDidLoadNotification"
          ? "native.react-js-loaded" : "native.react-content-appeared") })
      }
    }
    guard sequence <= 64 else { return }
    let value: [String: Any] = [
      "version": 1,
      "name": name,
      "uptimeMs": ProcessInfo.processInfo.systemUptime * 1000,
      "mainThread": Thread.isMainThread,
      "sequence": sequence
    ]
    if let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]),
      let json = String(data: data, encoding: .utf8) {
      write("[podium-startup-native] " + json)
    }
  }

  static func beginRuntime() -> [String: Any] {
    lock.lock()
    runtimeOrdinal += 1
    let ordinal = runtimeOrdinal
    lock.unlock()
    mark("native.js-reporter-ready")
    return ["runtimeOrdinal": ordinal, "sampledUptimeMs": ProcessInfo.processInfo.systemUptime * 1000]
  }

  static func write(_ line: String) {
    guard line.utf8.count <= 960, line.hasPrefix("[podium-startup") else { return }
    os_log("%{public}@", log: log, type: .default, line)
  }
}

public final class PodiumStartupModule: Module {
  public func definition() -> ModuleDefinition {
    Name("PodiumStartup")
    Function("beginRuntime") { PodiumStartupClock.beginRuntime() }
    Function("uptimeMs") { ProcessInfo.processInfo.systemUptime * 1000 }
    Function("write") { (line: String) in PodiumStartupClock.write(line) }
  }
}
