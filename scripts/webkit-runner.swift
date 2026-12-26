import WebKit
import AppKit

let urlString = CommandLine.arguments[1]
let shotPath = CommandLine.arguments.count > 2 ? CommandLine.arguments[2] : nil

class Runner: NSObject, WKNavigationDelegate {
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    Task { @MainActor in
      do {
        let res = try await webView.callAsyncJavaScript(
          "return JSON.stringify(await window.__RUN_WEBKIT_BENCH__())",
          arguments: [:],
          in: nil,
          contentWorld: .page
        )
        print(res as? String ?? "null")
      } catch {
        fputs("ERR \(error)\n", stderr)
        exit(1)
      }
      if let outPath = shotPath {
        let cfg = WKSnapshotConfiguration()
        cfg.rect = CGRect(x: 0, y: 0, width: 1120, height: 780)
        if let img = try? await webView.takeSnapshot(configuration: cfg),
           let tiff = img.tiffRepresentation,
           let rep = NSBitmapImageRep(data: tiff),
           let png = rep.representation(using: .png, properties: [:]) {
          try? png.write(to: URL(fileURLWithPath: outPath))
        }
      }
      exit(0)
    }
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let win = NSWindow(
  contentRect: NSRect(x: 0, y: 0, width: 1120, height: 780),
  styleMask: [.borderless],
  backing: .buffered,
  defer: false
)
let view = WKWebView(frame: win.contentView!.bounds)
let delegate = Runner()
view.navigationDelegate = delegate
win.contentView!.addSubview(view)
win.orderBack(nil)
view.load(URLRequest(url: URL(string: urlString)!))
DispatchQueue.main.asyncAfter(deadline: .now() + 90) {
  fputs("TIMEOUT\n", stderr)
  exit(1)
}
app.run()
