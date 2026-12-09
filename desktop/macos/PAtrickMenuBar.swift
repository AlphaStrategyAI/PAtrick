import Cocoa
import Foundation

private enum ServiceEvent {
  case starting
  case ready(String)
  case open(String, String)
  case failed(String, String, String)
}

private final class LocalSetupSessionDelegate: NSObject, URLSessionTaskDelegate {
  func urlSession(_ session: URLSession, task: URLSessionTask,
                  willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                  completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}

private final class ManagedService {
  private let lifecycleQueue = DispatchQueue(label: "ai.alphastrategy.patrick.lifecycle", qos: .userInitiated)
  private let publish: (Int, ServiceEvent) -> Void
  private let setupSession = URLSession(configuration: .ephemeral, delegate: LocalSetupSessionDelegate(), delegateQueue: nil)
  // Only the lifecycle queue reads or writes these fields.
  private var serverProcess: Process?
  private var launchGeneration = 0
  private var intentionalStop = false
  private var terminationDeadline: DispatchTime?
  private var alertShownForGeneration: Set<Int> = []
  private var nodeDiagnostics: [String] = []

  init(publish: @escaping (Int, ServiceEvent) -> Void) {
    self.publish = publish
  }

  private var env: [String: String] { ProcessInfo.processInfo.environment }

  private func environmentPath(_ key: String) -> String? {
    guard let path = env[key]?.trimmingCharacters(in: .whitespacesAndNewlines), !path.isEmpty else { return nil }
    return NSString(string: path).expandingTildeInPath
  }

  private var home: URL { FileManager.default.homeDirectoryForCurrentUser }
  var dataDir: String { environmentPath("PATRICK_DATA_DIR") ?? home.appendingPathComponent(".patrick/local").path }
  var logsDir: String { home.appendingPathComponent("Library/Logs/PAtrick").path }
  var launchAgentPlistPath: String {
    home.appendingPathComponent("Library/LaunchAgents/ai.alphastrategy.patrick.local.plist").path
  }

  private struct RuntimeLayout {
    let directory: String
    let arguments: [String]
    let standalone: Bool
  }

  private func resolveAppDir() -> RuntimeLayout? {
    let candidates = [environmentPath("PATRICK_APP_DIR"), Bundle.main.resourceURL?.appendingPathComponent("app").path,
                      home.appendingPathComponent(".patrick/app").path].compactMap { $0 }
    let fm = FileManager.default
    for dir in candidates where fm.isReadableFile(atPath: "\(dir)/server.mjs") {
      return RuntimeLayout(directory: dir, arguments: ["\(dir)/server.mjs"], standalone: true)
    }
    for dir in candidates {
      let server = "\(dir)/apps/service/src/server.ts"
      let loader = "\(dir)/scripts/ts-loader.mjs"
      if fm.isReadableFile(atPath: server), fm.isReadableFile(atPath: loader) {
        return RuntimeLayout(directory: dir, arguments: ["--import", loader, server], standalone: false)
      }
    }
    return nil
  }

  private func resolveNodeBin() -> (path: String?, details: [String]) {
    let fm = FileManager.default
    var candidates = [Bundle.main.resourceURL?.appendingPathComponent("node/bin/node").path,
                      home.appendingPathComponent(".patrick/runtime/node/bin/node").path,
                      environmentPath("PATRICK_NODE_BIN")].compactMap { $0 }
    candidates += ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]
    let nvmVersions = "\(environmentPath("NVM_DIR") ?? home.appendingPathComponent(".nvm").path)/versions/node"
    let versions = (try? fm.contentsOfDirectory(atPath: nvmVersions)) ?? []
    candidates += versions.sorted { $0.compare($1, options: .numeric) == .orderedDescending }
      .map { "\(nvmVersions)/\($0)/bin/node" }
    candidates += (env["PATH"] ?? "").split(separator: ":").map { "\($0)/node" }

    var visited: Set<String> = []
    var details: [String] = []
    for bin in candidates where visited.insert(bin).inserted {
      guard fm.isExecutableFile(atPath: bin) else {
        details.append("\(bin): not executable or missing")
        continue
      }
      let probe = Process()
      probe.executableURL = URL(fileURLWithPath: bin)
      probe.arguments = ["-e", "const [maj,min]=process.versions.node.split('.').map(Number); if (maj<22 || (maj===22 && min<13)) process.exit(2); require('node:sqlite');"]
      probe.standardOutput = FileHandle.nullDevice
      probe.standardError = FileHandle.nullDevice
      let done = DispatchSemaphore(value: 0)
      probe.terminationHandler = { _ in done.signal() }
      do {
        try probe.run()
        if done.wait(timeout: .now() + 2) == .timedOut {
          if probe.isRunning { probe.terminate() }
          details.append("\(bin): probe timed out")
        } else if probe.terminationReason == .exit && probe.terminationStatus == 0 {
          details.append("\(bin): passed Node >= 22.13 and node:sqlite checks")
          return (bin, details)
        } else {
          details.append("\(bin): version/SQLite probe failed (status \(probe.terminationStatus))")
        }
      } catch {
        details.append("\(bin): \(error.localizedDescription)")
      }
    }
    return (nil, details)
  }

  private struct RuntimeMetadata: Decodable {
    let pid: Int32
    let url: String
    let origin: String?

    var baseUrl: String { url.hasSuffix("/") ? String(url.dropLast()) : url }
  }

  private struct WorkspaceSettings: Decodable {
    let directory: String
    let available: Bool
  }

  private func readRuntime(matchingPid: Int32) -> RuntimeMetadata? {
    let location = URL(fileURLWithPath: dataDir).appendingPathComponent("runtime.json")
    guard let data = try? Data(contentsOf: location),
          let metadata = try? JSONDecoder().decode(RuntimeMetadata.self, from: data),
          metadata.pid == matchingPid, let url = URL(string: metadata.url),
          url.scheme == "http", url.user == nil, url.password == nil,
          let host = url.host, ["127.0.0.1", "localhost", "::1", "[::1]"].contains(host) else { return nil }
    return metadata
  }

  func start(generation: Int, openOnReady: Bool) {
    lifecycleQueue.async {
      self.launchGeneration = generation
      self.alertShownForGeneration.removeAll()
      self.nodeDiagnostics = []
      self.emit(.starting)
      guard self.stopManagedService() else {
        self.fail("旧服务未能停止。", "The previous service did not stop.")
        return
      }
      self.intentionalStop = false
      guard let layout = self.resolveAppDir() else {
        self.fail("未找到 PAtrick 运行包。", "The PAtrick runtime is missing.")
        return
      }
      // Probes can be slow for broken Node installations; let Quit invalidate them immediately.
      DispatchQueue.global(qos: .userInitiated).async {
        let probe = self.resolveNodeBin()
        self.lifecycleQueue.async {
          guard self.launchGeneration == generation, !self.intentionalStop else { return }
          self.nodeDiagnostics = probe.details
          guard let node = probe.path else {
            self.fail("未找到支持 SQLite 的 Node.js（需 22.13 或更新版本）。",
                      "No compatible Node.js found (22.13 or newer with node:sqlite required).")
            return
          }
          self.launch(layout: layout, node: node, generation: generation, openOnReady: openOnReady)
        }
      }
    }
  }

  private func launch(layout: RuntimeLayout, node: String, generation: Int, openOnReady: Bool) {
    let child = Process()
    child.executableURL = URL(fileURLWithPath: node)
    child.currentDirectoryURL = URL(fileURLWithPath: layout.directory)
    child.arguments = layout.standalone ? layout.arguments : ["--env-file-if-exists=\(layout.directory)/.env"] + layout.arguments
    var childEnv = env
    let nodeDir = URL(fileURLWithPath: node).deletingLastPathComponent().path
    childEnv["PATH"] = "\(nodeDir):\(childEnv["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin")"
    childEnv["PATRICK_PROFILE"] = "local"
    childEnv["PATRICK_HOST"] = childEnv["PATRICK_HOST"] ?? "127.0.0.1"
    childEnv["PATRICK_PORT"] = childEnv["PATRICK_PORT"] ?? "7777"
    childEnv["PATRICK_AUTO_PORT"] = "1"
    childEnv["PATRICK_DATA_DIR"] = dataDir
    childEnv["PATRICK_WORKSPACE_DIR"] = environmentPath("PATRICK_WORKSPACE_DIR")
    child.environment = childEnv

    child.terminationHandler = { [weak self] stopped in
      guard let self = self else { return }
      self.lifecycleQueue.async {
        guard self.serverProcess === stopped else { return }
        self.serverProcess = nil
        guard self.launchGeneration == generation, !self.intentionalStop else { return }
        self.fail("服务异常退出，请查看日志。", "The service exited unexpectedly. See the logs.",
                  exit: "\(stopped.terminationStatus) (\(stopped.terminationReason == .exit ? "exit" : "signal"))")
      }
    }

    do {
      let fm = FileManager.default
      for dir in [dataDir, logsDir] {
        try fm.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: nil)
      }
      let logPath = "\(logsDir)/menubar.log"
      if !fm.fileExists(atPath: logPath) { _ = fm.createFile(atPath: logPath, contents: nil) }
      let log = try FileHandle(forWritingTo: URL(fileURLWithPath: logPath))
      defer { try? log.close() }
      _ = try log.seekToEnd()
      child.standardOutput = log
      child.standardError = log
      try child.run()
      serverProcess = child
      terminationDeadline = nil
      pollHealth(child, generation: generation, deadline: .now() + 30, openOnReady: openOnReady)
    } catch {
      nodeDiagnostics.append("Launch error: \(error.localizedDescription)")
      fail("无法启动 PAtrick 服务。", "Could not start the PAtrick service.")
    }
  }

  private func isCurrent(_ child: Process, generation: Int) -> Bool {
    launchGeneration == generation && !intentionalStop && serverProcess === child && child.isRunning
  }

  private func pollHealth(_ child: Process, generation: Int, deadline: DispatchTime, openOnReady: Bool) {
    guard isCurrent(child, generation: generation) else { return }
    if DispatchTime.now() >= deadline {
      fail("服务健康检查超时，请查看日志。", "The service did not pass its health check in time. See the logs.")
      _ = stopManagedService()
      return
    }
    let retry = {
      self.lifecycleQueue.asyncAfter(deadline: .now() + .milliseconds(200)) {
        self.pollHealth(child, generation: generation, deadline: deadline, openOnReady: openOnReady)
      }
    }
    guard let runtime = readRuntime(matchingPid: child.processIdentifier),
          let health = URL(string: "\(runtime.baseUrl)/healthz") else {
      retry()
      return
    }
    URLSession.shared.dataTask(with: URLRequest(url: health, timeoutInterval: 1.5)) { _, response, error in
      self.lifecycleQueue.async {
        guard self.isCurrent(child, generation: generation) else { return }
        let url = runtime.baseUrl
        guard error == nil, (response as? HTTPURLResponse)?.statusCode == 200,
              DispatchTime.now() < deadline, self.readRuntime(matchingPid: child.processIdentifier)?.baseUrl == url else {
          retry()
          return
        }
        self.emit(.ready(url))
        if openOnReady {
          self.detectNeedsSetup(runtime: runtime) { needsSetup in
            self.lifecycleQueue.async {
              guard self.isCurrent(child, generation: generation) else { return }
              self.emit(.open(url, needsSetup ? "/setup" : "/"))
            }
          }
        }
      }
    }.resume()
  }

  private func requestLocalSetup(runtime: RuntimeMetadata, path: String, completion: @escaping (Data?) -> Void) {
    let baseUrl = runtime.baseUrl
    guard let sessionUrl = URL(string: "\(baseUrl)/api/v1/session/local"),
          let setupUrl = URL(string: "\(baseUrl)\(path)") else {
      completion(nil)
      return
    }
    var sessionRequest = URLRequest(url: sessionUrl, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2.5)
    sessionRequest.httpMethod = "POST"
    sessionRequest.httpShouldHandleCookies = false
    sessionRequest.setValue(runtime.origin ?? baseUrl, forHTTPHeaderField: "Origin")
    sessionRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
    sessionRequest.httpBody = Data("{}".utf8)
    setupSession.dataTask(with: sessionRequest) { _, response, error in
      guard error == nil, let response = response as? HTTPURLResponse, response.statusCode == 200,
            let header = response.value(forHTTPHeaderField: "Set-Cookie"),
            let cookie = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header], for: sessionUrl)
              .first(where: { $0.name == "patrick_session" }) else {
        completion(nil)
        return
      }
      var setupRequest = URLRequest(url: setupUrl, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2.5)
      setupRequest.httpShouldHandleCookies = false
      setupRequest.setValue("\(cookie.name)=\(cookie.value)", forHTTPHeaderField: "Cookie")
      self.setupSession.dataTask(with: setupRequest) { data, response, error in
        guard error == nil, (response as? HTTPURLResponse)?.statusCode == 200 else {
          completion(nil)
          return
        }
        completion(data)
      }.resume()
    }.resume()
  }

  private func detectNeedsSetup(runtime: RuntimeMetadata, completion: @escaping (Bool) -> Void) {
    requestLocalSetup(runtime: runtime, path: "/api/v1/setup/status") { data in
      guard let data = data, let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        completion(false)
        return
      }
      completion(json["needs_setup"] as? Bool == true && json["dismissed"] as? Bool != true)
    }
  }

  func readWorkspaceDirectory(generation: Int, completion: @escaping (String?) -> Void) {
    lifecycleQueue.async {
      guard let child = self.serverProcess, self.isCurrent(child, generation: generation),
            let runtime = self.readRuntime(matchingPid: child.processIdentifier) else {
        completion(nil)
        return
      }
      self.requestLocalSetup(runtime: runtime, path: "/api/v1/setup/workspace") { data in
        guard let data = data, let settings = try? JSONDecoder().decode(WorkspaceSettings.self, from: data),
              settings.available, settings.directory.hasPrefix("/") else {
          completion(nil)
          return
        }
        completion(settings.directory)
      }
    }
  }

  @discardableResult
  private func stopManagedService() -> Bool {
    intentionalStop = true
    guard let child = serverProcess, child.isRunning else {
      serverProcess = nil
      return true
    }
    let deadline = terminationDeadline ?? (DispatchTime.now() + 2)
    if terminationDeadline == nil {
      terminationDeadline = deadline
      child.terminate()
    }
    while child.isRunning, DispatchTime.now() < deadline { Thread.sleep(forTimeInterval: 0.02) }
    if child.isRunning { return false }
    serverProcess = nil
    return true
  }

  func stop(completion: @escaping () -> Void) {
    lifecycleQueue.async {
      self.stopManagedService()
      DispatchQueue.main.async { completion() }
    }
  }

  private func emit(_ event: ServiceEvent) {
    let generation = launchGeneration
    DispatchQueue.main.async { self.publish(generation, event) }
  }

  private func lastLogLines() -> String {
    guard let log = try? FileHandle(forReadingFrom: URL(fileURLWithPath: "\(logsDir)/menubar.log")) else {
      return "(no log yet)"
    }
    defer { try? log.close() }
    do {
      let end = try log.seekToEnd()
      let limit: UInt64 = 64 * 1024
      try log.seek(toOffset: end > limit ? end - limit : 0)
      let tail = String(decoding: try log.read(upToCount: Int(limit)) ?? Data(), as: UTF8.self)
      var lines = tail.components(separatedBy: .newlines)
      if lines.last == "" { lines.removeLast() }
      return lines.suffix(30).joined(separator: "\n")
    } catch {
      return "(could not read log: \(error.localizedDescription))"
    }
  }

  private func fail(_ zh: String, _ en: String, exit: String = "not available") {
    guard alertShownForGeneration.insert(launchGeneration).inserted else { return }
    #if arch(arm64)
    let architecture = "arm64"
    #else
    let architecture = "x64"
    #endif
    let node = nodeDiagnostics.isEmpty ? "(not probed)" : nodeDiagnostics.joined(separator: "\n")
    emit(.failed(zh, en, """
      \(zh) / \(en)
      OS: \(ProcessInfo.processInfo.operatingSystemVersionString)
      Arch: \(architecture)
      Exit status: \(exit)
      Node probes:
      \(node)
      Last 30 log lines (up to 64 KiB):
      \(lastLogLines())
      """))
  }

  func toggleLaunchAtLogin(completion: @escaping (Bool) -> Void) {
    DispatchQueue.global(qos: .utility).async {
      let fm = FileManager.default
      if let layout = self.resolveAppDir(), let node = self.resolveNodeBin().path {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: node)
        proc.currentDirectoryURL = URL(fileURLWithPath: layout.directory)
        let flag = fm.fileExists(atPath: self.launchAgentPlistPath) ? "--uninstall" : "--install"
        var args = ["\(layout.directory)/scripts/install-launchagent.mjs", flag, "--data-dir", self.dataDir, "--node", node]
        let bundlePath = Bundle.main.bundlePath
        if bundlePath.hasSuffix(".app") {
          args += ["--app-bundle", bundlePath]
        } else if layout.standalone {
          args += ["--standalone"]
        }
        proc.arguments = args
        do {
          try proc.run()
          proc.waitUntilExit()
        } catch {
          NSLog("PAtrick Start at Login: %@", error.localizedDescription)
        }
      }
      let enabled = fm.fileExists(atPath: self.launchAgentPlistPath)
      DispatchQueue.main.async { completion(enabled) }
    }
  }
}

final class PAtrickMenuBarDelegate: NSObject, NSApplicationDelegate {
  private var statusItem: NSStatusItem!
  private var statusMenuItem: NSMenuItem!
  private var launchAtLoginItem: NSMenuItem!
  private var activeUrl: String?
  private var generation = 0
  private var quitting = false
  private var shutdownComplete = false
  private var togglingLogin = false
  private lazy var service = ManagedService { [weak self] generation, event in
    guard let self = self, generation == self.generation, !self.quitting else { return }
    self.present(event)
  }

  private func t(_ zh: String, _ en: String) -> String {
    Locale.preferredLanguages.first?.lowercased().hasPrefix("zh") == true ? zh : en
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let bundleId = Bundle.main.bundleIdentifier ?? "ai.alphastrategy.patrick.menubar"
    let myPid = ProcessInfo.processInfo.processIdentifier
    if Bundle.main.bundleIdentifier != nil,
       NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).contains(where: { $0.processIdentifier != myPid }) {
      NSApp.terminate(nil)
      return
    }
    setupStatusMenu()
    start(openOnReady: true)
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if !quitting, let url = activeUrl { openBrowser(base: url, path: "/") }
    return false
  }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    if shutdownComplete { return .terminateNow }
    if !quitting { beginQuit { sender.reply(toApplicationShouldTerminate: true) } }
    return .terminateLater
  }
  private func setupStatusMenu() {
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    if let button = statusItem.button {
      button.title = "PAtrick"
      button.toolTip = t("PAtrick 本地个人智能助手", "PAtrick Local Workbench")
    }

    let menu = NSMenu()
    statusMenuItem = NSMenuItem(
      title: t("状态：正在启动...", "Status: Starting..."),
      action: nil,
      keyEquivalent: ""
    )
    statusMenuItem.isEnabled = false
    menu.addItem(statusMenuItem)
    menu.addItem(NSMenuItem.separator())

    let openWorkbench = NSMenuItem(
      title: t("打开工作台", "Open Workbench"),
      action: #selector(handleOpenWorkbench(_:)),
      keyEquivalent: "o"
    )
    openWorkbench.target = self
    menu.addItem(openWorkbench)

    let openSetup = NSMenuItem(
      title: t("初始引导与 AI 配置", "Setup & AI Configuration"),
      action: #selector(handleOpenSetup(_:)),
      keyEquivalent: ","
    )
    openSetup.target = self
    menu.addItem(openSetup)

    let restartItem = NSMenuItem(
      title: t("重启服务", "Restart Service"),
      action: #selector(handleRestartService(_:)),
      keyEquivalent: "r"
    )
    restartItem.target = self
    menu.addItem(restartItem)

    menu.addItem(NSMenuItem.separator())

    launchAtLoginItem = NSMenuItem(
      title: t("登录时自动启动", "Start at Login"),
      action: #selector(handleToggleLaunchAtLogin(_:)),
      keyEquivalent: ""
    )
    launchAtLoginItem.target = self
    launchAtLoginItem.state = FileManager.default.fileExists(atPath: service.launchAgentPlistPath) ? .on : .off
    menu.addItem(launchAtLoginItem)

    let openWorkspaceItem = NSMenuItem(
      title: t("打开 Markdown 工作区", "Open Markdown Workspace"),
      action: #selector(handleOpenWorkspace(_:)),
      keyEquivalent: ""
    )
    openWorkspaceItem.target = self
    menu.addItem(openWorkspaceItem)

    let openLogsItem = NSMenuItem(
      title: t("打开运行日志", "Open Logs"),
      action: #selector(handleOpenLogs(_:)),
      keyEquivalent: ""
    )
    openLogsItem.target = self
    menu.addItem(openLogsItem)

    menu.addItem(NSMenuItem.separator())

    let quitItem = NSMenuItem(
      title: t("退出 PAtrick", "Quit PAtrick"),
      action: #selector(handleQuit(_:)),
      keyEquivalent: "q"
    )
    quitItem.target = self
    menu.addItem(quitItem)

    statusItem.menu = menu
  }

  private func start(openOnReady: Bool) {
    guard !quitting else { return }
    generation += 1
    activeUrl = nil
    service.start(generation: generation, openOnReady: openOnReady)
  }

  private func setStatus(symbol: String, title: String, detail: String) {
    statusMenuItem.title = detail
    guard let button = statusItem.button else { return }
    button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: detail)
    button.imagePosition = button.image == nil ? .noImage : .imageLeading
    button.title = "PAtrick · \(title)"
    button.toolTip = detail
    button.setAccessibilityLabel("PAtrick — \(detail)")
  }

  private func present(_ event: ServiceEvent) {
    switch event {
    case .starting:
      setStatus(symbol: "arrow.triangle.2.circlepath", title: t("启动中", "Starting"), detail: "正在启动 / Starting")
    case let .ready(url):
      activeUrl = url
      setStatus(symbol: "circle.fill", title: t("运行中", "Running"), detail: "运行中 / Running: \(url)")
    case let .open(url, path):
      openBrowser(base: url, path: path)
    case let .failed(zh, en, diagnostics):
      activeUrl = nil
      setStatus(symbol: "exclamationmark.triangle.fill", title: t("错误", "Error"), detail: "\(zh) / \(en)")
      let alertGeneration = generation
      let alert = NSAlert()
      alert.alertStyle = .warning
      alert.messageText = "PAtrick 服务不可用 / PAtrick service unavailable"
      alert.informativeText = "\(zh)\n\(en)"
      _ = alert.addButton(withTitle: "重试 / Retry")
      _ = alert.addButton(withTitle: "打开日志 / Open Logs")
      _ = alert.addButton(withTitle: "复制诊断信息 / Copy Diagnostics")
      if #available(macOS 14.0, *) {
        NSApp.activate()
      } else {
        NSApp.activate(ignoringOtherApps: true)
      }
      let response = alert.runModal()
      guard !quitting, generation == alertGeneration else { return }
      switch response {
      case .alertFirstButtonReturn: start(openOnReady: true)
      case .alertSecondButtonReturn: handleOpenLogs(nil)
      case .alertThirdButtonReturn:
        _ = NSPasteboard.general.clearContents()
        _ = NSPasteboard.general.setString(diagnostics, forType: .string)
      default: break
      }
    }
  }

  private func openBrowser(base: String, path: String) {
    if let target = URL(string: "\(base)\(path)") { _ = NSWorkspace.shared.open(target) }
  }

  @objc private func handleOpenWorkbench(_ sender: Any?) {
    if let url = activeUrl { openBrowser(base: url, path: "/") }
  }

  @objc private func handleOpenSetup(_ sender: Any?) {
    if let url = activeUrl { openBrowser(base: url, path: "/setup") }
  }

  @objc private func handleRestartService(_ sender: Any?) { start(openOnReady: false) }

  @objc private func handleToggleLaunchAtLogin(_ sender: Any?) {
    guard !quitting, !togglingLogin else { return }
    togglingLogin = true
    service.toggleLaunchAtLogin { enabled in
      self.togglingLogin = false
      self.launchAtLoginItem.state = enabled ? .on : .off
    }
  }

  @objc private func handleOpenWorkspace(_ sender: Any?) {
    guard !quitting else { return }
    guard activeUrl != nil else {
      showWorkspaceUnavailable("请在 PAtrick 服务启动后重试。", "Try again once the PAtrick service is running.")
      return
    }
    let currentGeneration = generation
    service.readWorkspaceDirectory(generation: currentGeneration) { [weak self] path in
      guard let self = self else { return }
      DispatchQueue.main.async {
        guard !self.quitting, self.generation == currentGeneration, self.activeUrl != nil else { return }
        var isDirectory: ObjCBool = false
        guard let path = path, FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory),
              isDirectory.boolValue, NSWorkspace.shared.open(URL(fileURLWithPath: path, isDirectory: true)) else {
          self.showWorkspaceUnavailable("请在工作台的「设置 → 工作资料区」检查 Markdown 保存目录。",
                                        "Check the Markdown save directory in Settings → Work Materials.")
          return
        }
      }
    }
  }

  private func showWorkspaceUnavailable(_ zh: String, _ en: String) {
    let alert = NSAlert()
    alert.alertStyle = .warning
    alert.messageText = t("无法打开 Markdown 工作区", "Could Not Open Markdown Workspace")
    alert.informativeText = t(zh, en)
    if #available(macOS 14.0, *) {
      NSApp.activate()
    } else {
      NSApp.activate(ignoringOtherApps: true)
    }
    _ = alert.runModal()
  }

  @objc private func handleOpenLogs(_ sender: Any?) {
    let path = service.logsDir
    try? FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: true)
    _ = NSWorkspace.shared.open(URL(fileURLWithPath: path))
  }

  private func beginQuit(completion: @escaping () -> Void) {
    quitting = true
    service.stop {
      self.shutdownComplete = true
      completion()
    }
  }

  @objc private func handleQuit(_ sender: Any?) {
    guard !quitting else { return }
    beginQuit { NSApp.terminate(nil) }
  }
}

let app = NSApplication.shared
let delegate = PAtrickMenuBarDelegate()
app.delegate = delegate
_ = app.setActivationPolicy(.accessory)
app.run()
