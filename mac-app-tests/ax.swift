// Accessibility helper of the Mac app tests (POD-9512): read windows, press controls, real mouse
// and keyboard input. Usage: ax <command> <pid> …
import ApplicationServices
import AppKit
import Foundation

func attr(_ e: AXUIElement, _ name: String) -> AnyObject? {
  var v: AnyObject?
  return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}
func str(_ e: AXUIElement, _ name: String) -> String {
  guard let v = attr(e, name) else { return "" }
  if let s = v as? String { return s }
  if let n = v as? NSNumber { return n.stringValue }
  return ""
}
func frame(_ e: AXUIElement) -> CGRect {
  var p = CGPoint.zero, s = CGSize.zero
  if let v = attr(e, kAXPositionAttribute) { AXValueGetValue(v as! AXValue, .cgPoint, &p) }
  if let v = attr(e, kAXSizeAttribute) { AXValueGetValue(v as! AXValue, .cgSize, &s) }
  return CGRect(origin: p, size: s)
}
struct Node { let e: AXUIElement; let depth: Int; let role: String; let text: String; let frame: CGRect }
func label(_ e: AXUIElement) -> String {
  ["AXTitle", "AXDescription", "AXValue", "AXHelp", "AXPlaceholderValue"].map { str(e, $0) }
    .filter { !$0.isEmpty }.joined(separator: " | ").replacingOccurrences(of: "\n", with: " ")
}
func walk(_ root: AXUIElement, _ max: Int, _ out: inout [Node], _ depth: Int = 0) {
  if depth > max || out.count > 6000 { return }
  out.append(Node(e: root, depth: depth, role: str(root, kAXRoleAttribute), text: label(root), frame: frame(root)))
  var kids = (attr(root, kAXChildrenAttribute) as? [AXUIElement]) ?? []
  if depth == 0 {
    kids = (attr(root, kAXWindowsAttribute) as? [AXUIElement]) ?? kids  // windows first, never the menu bar
  }
  for k in kids { walk(k, max, &out, depth + 1) }
}
func nodes(_ pid: pid_t) -> [Node] {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 5)
  var out: [Node] = []
  walk(app, 60, &out)
  return out
}
func matches(_ s: String, _ re: String) -> Bool { s.range(of: re, options: [.regularExpression, .caseInsensitive]) != nil }
func pick(_ pid: pid_t, _ re: String, _ role: String?) -> Node? {
  let found = nodes(pid).filter { matches($0.text, re) && (role == nil || matches($0.role, role!)) }
  let live = found.filter { $0.frame.width > 1 && $0.frame.height > 1 }
  let order = ["AXButton", "AXLink", "AXPopUpButton", "AXMenuItem", "AXRadioButton", "AXCheckBox", "AXTextField", "AXTextArea"]
  return (live.isEmpty ? found : live).min { (order.firstIndex(of: $0.role) ?? 99) < (order.firstIndex(of: $1.role) ?? 99) }
}
func post(_ type: CGEventType, _ p: CGPoint, _ clicks: Int64 = 1) {
  let e = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: p, mouseButton: .left)!
  e.setIntegerValueField(.mouseEventClickState, value: clicks)
  e.post(tap: .cghidEventTap)
}
func click(_ p: CGPoint, _ times: Int = 1) {
  post(.mouseMoved, p); usleep(60_000)
  for i in 1...times { post(.leftMouseDown, p, Int64(i)); usleep(40_000); post(.leftMouseUp, p, Int64(i)); usleep(60_000) }
}
func show(_ n: Node) -> String {
  "\(n.role)\t\(Int(n.frame.minX)),\(Int(n.frame.minY)) \(Int(n.frame.width))x\(Int(n.frame.height))\t\(n.text.prefix(160))"
}
func fail(_ s: String) -> Never { FileHandle.standardError.write((s + "\n").data(using: .utf8)!); exit(1) }

let a = CommandLine.arguments
guard a.count > 1 else { fail("ax trusted|dump|find|press|click|at|dclickat|drag|type|key|front|windows|pids") }
func pid(_ i: Int = 2) -> pid_t { pid_t(a[i])! }
switch a[1] {
case "trusted": print(AXIsProcessTrusted(), CGPreflightScreenCaptureAccess(), CGPreflightPostEventAccess())
case "pids":  // running apps with a user interface
  for r in NSWorkspace.shared.runningApplications { print(r.processIdentifier, r.bundleIdentifier ?? "-", r.isActive, r.isHidden, r.bundleURL?.path ?? "-") }
case "dump":
  for n in nodes(pid()) where !n.text.isEmpty || n.depth < 3 { print(String(repeating: " ", count: min(n.depth, 20)) + show(n)) }
case "find":
  guard let n = pick(pid(), a[3], a.count > 4 ? a[4] : nil) else { fail("not found: \(a[3])") }
  print(show(n))
case "press":  // the accessibility action, as VoiceOver does it
  guard let n = pick(pid(), a[3], a.count > 4 ? a[4] : nil) else { fail("not found: \(a[3])") }
  let r = AXUIElementPerformAction(n.e, kAXPressAction as CFString)
  print(r.rawValue, show(n)); if r != .success { exit(2) }
case "click":  // a real mouse click on the control
  guard let n = pick(pid(), a[3], a.count > 4 ? a[4] : nil) else { fail("not found: \(a[3])") }
  click(CGPoint(x: n.frame.midX, y: n.frame.midY)); print(show(n))
case "at": click(CGPoint(x: Double(a[2])!, y: Double(a[3])!))
case "rclickat":
  let p = CGPoint(x: Double(a[2])!, y: Double(a[3])!)
  post(.mouseMoved, p); usleep(100_000)
  for t in [CGEventType.rightMouseDown, .rightMouseUp] {
    CGEvent(mouseEventSource: nil, mouseType: t, mouseCursorPosition: p, mouseButton: .right)!.post(tap: .cghidEventTap); usleep(60_000)
  }
case "dclickat": click(CGPoint(x: Double(a[2])!, y: Double(a[3])!), 2)
case "drag":  // drag x1 y1 x2 y2
  let p = CGPoint(x: Double(a[2])!, y: Double(a[3])!), q = CGPoint(x: Double(a[4])!, y: Double(a[5])!)
  post(.mouseMoved, p); usleep(100_000); post(.leftMouseDown, p); usleep(300_000)
  for i in 1...40 { let t = Double(i) / 40; post(.leftMouseDragged, CGPoint(x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t)); usleep(20_000) }
  usleep(500_000); post(.leftMouseUp, q)
case "type":
  for c in a[2].utf16 {
    var u = c
    for down in [true, false] {
      let e = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)!
      e.flags = []  // else a Cmd pressed just before still counts and letters become shortcuts
      e.keyboardSetUnicodeString(stringLength: 1, unicodeString: &u); e.post(tap: .cghidEventTap)
    }
    usleep(12_000)
  }
case "key":  // key <code> [cmd,shift,alt,ctrl]
  var f: CGEventFlags = []
  if a.count > 3 { for m in a[3].split(separator: ",") { f.insert(["cmd": .maskCommand, "shift": .maskShift, "alt": .maskAlternate, "ctrl": .maskControl][String(m)]!) } }
  for down in [true, false] { let e = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(a[2])!, keyDown: down)!; e.flags = down ? f : []; e.post(tap: .cghidEventTap); usleep(30_000) }
case "front":
  print(NSRunningApplication(processIdentifier: pid())?.activate(options: [.activateAllWindows]) ?? false)
case "windows":
  let app = AXUIElementCreateApplication(pid())
  for w in (attr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? [] {
    let f = frame(w)
    print("\(Int(f.minX)) \(Int(f.minY)) \(Int(f.width)) \(Int(f.height))\t\(str(w, "AXSubrole"))\tmin=\(str(w, "AXMinimized"))\tfull=\(str(w, "AXFullScreen"))\t\(str(w, kAXTitleAttribute))")
  }
default: fail("unknown command")
}
